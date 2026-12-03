/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A Mod written for Claude Code 2.1.332 on the built CLI in headless runs: it
 * hooks events Qwen Code does not run, registers a command with an alias and
 * one for the terminal alone, and answers turn.complete with `by`.
 *
 * 日本語
 * Claude Code 2.1.332 向けに書かれた Mod を、ビルド済み CLI のヘッドレス実行で動かす: この Mod は
 * Qwen Code が実行しないイベントにフックし、エイリアス付きのコマンドと端末（TUI）専用のコマンドを登録し、
 * turn.complete に `by`（記録の発信元）付きで応答する。
 *
 * 【補足】このファイルの役割: 他ツール（Claude Code）向けに書かれた Mod の互換性を検証する E2E テスト。
 * 未対応イベントは警告して読み飛ばすこと、エイリアスでのコマンド実行、組み込みコマンド名の予約、
 * 端末専用コマンドの拒否（モデルへ送らない）を、`-p`（ヘッドレス）+ `--output-format json` の出力で確認する。
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { removeScratchDir } from '../scratch-dir.js';

// 【補足】repo はリポジトリのルート、bundle はビルド済み CLI。run は execFile の Promise 版。json() は整形 JSON 書き出しヘルパー。
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = join(repo, 'dist/cli.js');
const run = promisify(execFile);
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

// 【補足】Mod 本体（テンプレートリテラルの文字列。register.js として書き出される）:
// - session.stop / vcs.*: Qwen Code では発生しないイベント → 読み込み時に「実行されない」旨の警告ログになる。
// - session.start: コマンド hello（エイリアス hi / theme、即時実行・非表示・ワークスペース不要）と、
//   端末専用の pane を登録する。
// - command.run: hello / pane が実行されたときの応答を返す（isTextDisplayOnly は表示専用テキストの意味）。
// - turn.complete: 後続の結果に text: 'note' と by を付けて返す。
const MOD = `export function register(on) {
  on('session.stop', ($, e, next) => next(e));
  on('vcs.*', ($, e, next) => next(e));
  on('session.start', async ($, e, next) => {
    $.ui.invalidate('tool.offer');
    await $.command.register({
      name: 'hello', description: 'Say hello', aliases: ['hi', 'theme'],
      immediate: true, isHidden: true, isWorkspaceFree: true,
    });
    await $.command.register({ name: 'pane', description: 'Open a pane', isTerminalOnly: true });
    return next(e);
  });
  on('command.run', { command: 'hello' }, ($, e) =>
    ({ text: 'ran ' + e.command + ' ' + e.args, isTextDisplayOnly: true }));
  on('command.run', { command: 'pane' }, () => ({ text: 'pane opened' }));
  on('turn.complete', async ($, e, next) =>
    ({ ...(await next(e)), text: 'note', by: ['claude-332-mod'] }));
}`;

// 【補足】JSON 出力の 1 メッセージ。`Record<string, unknown>` はキーが文字列で値の型が不明なオブジェクト（Java の Map<String, Object> に近い）。
type Message = Record<string, unknown>;

describe('a Mod written for Claude Code 2.1.332 in headless runs', () => {
  let server: FakeOpenAIServer;
  let scratch: string;
  let workspace: string;
  let env: NodeJS.ProcessEnv;

  // 【補足】全テスト共通の準備: 一時ディレクトリに HOME・ワークスペース・Claude 互換プラグインを作り、
  // 設定で Mods を有効化して、偽モデル（常に 'Answer' を返す）を起動し、プラグインをインストールする。
  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'qwen-mods-claude-332-'));
    workspace = join(scratch, 'workspace');
    const home = join(scratch, 'home');
    const qwenHome = join(home, '.qwen');
    const plugin = join(scratch, 'claude-332-mod');
    for (const directory of [
      workspace,
      qwenHome,
      join(plugin, '.claude-plugin'),
      join(plugin, 'hooks'),
    ])
      mkdirSync(directory, { recursive: true });
    json(join(qwenHome, 'settings.json'), {
      experimental: { mods: true },
      general: { enableAutoUpdate: false },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
      security: {
        folderTrust: { enabled: false },
        auth: { selectedType: 'openai' },
      },
    });
    json(join(plugin, '.claude-plugin/plugin.json'), {
      name: 'claude-332-mod',
      version: '1.0.0',
    });
    json(join(plugin, 'hooks/hooks.json'), { modules: ['./register.js'] });
    writeFileSync(join(plugin, 'hooks/register.js'), MOD);
    server = await startFakeOpenAIServer(({ body }) =>
      body['stream'] === true ? { content: 'Answer' } : { content: '{}' },
    );
    env = {
      PATH: process.env['PATH'],
      HOME: home,
      USERPROFILE: home,
      QWEN_HOME: qwenHome,
      QWEN_RUNTIME_DIR: join(scratch, 'runtime'),
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: 'localhost,127.0.0.1',
      QWEN_SANDBOX: 'false',
      QWEN_CODE_DISABLE_CRON: '1',
      QWEN_CODE_DISABLE_UPDATE_CHECK: '1',
    };
    await run(
      process.execPath,
      [bundle, 'extensions', 'install', plugin, '--consent'],
      { cwd: workspace, env, timeout: 120_000 },
    );
  });

  afterAll(async () => {
    await server?.close();
    if (scratch) await removeScratchDir(scratch);
  });

  // 【補足】CLI を `-p <prompt> --output-format json` でヘッドレス実行し、JSON 出力を解析して返す。
  // logs: Mod の ui.log に相当する system/ui_log メッセージの本文、result: 最後（result）のメッセージ、
  // modelCalls: この実行中に偽モデルへ届いたストリーミングリクエスト数（0 ならモデルを呼んでいない）。
  // `({ stdout } = await ...)` は既存変数への分割代入（宣言なしの分割代入は括弧で囲む必要がある）。
  async function headless(prompt: string): Promise<{
    messages: Message[];
    logs: string[];
    result: Message;
    modelCalls: number;
  }> {
    const before = server.requests.length;
    let stdout: string;
    try {
      ({ stdout } = await run(
        process.execPath,
        [
          bundle,
          '-p',
          prompt,
          '--auth-type',
          'openai',
          '--model',
          'fixture',
          '--openai-base-url',
          server.baseUrl,
          '--openai-api-key',
          'fixture',
          '--output-format',
          'json',
        ],
        {
          cwd: workspace,
          env,
          timeout: 120_000,
          maxBuffer: 16 * 1024 * 1024,
        },
      ));
    } catch (error) {
      // A refused command exits 1 and still prints its result.
      // 日本語: 拒否されたコマンドは終了コード 1 で終わるが、結果はそのまま出力する。
      stdout = (error as { stdout: string }).stdout;
    }
    const messages = JSON.parse(stdout) as Message[];
    return {
      messages,
      logs: messages
        .filter(
          (message) =>
            message['type'] === 'system' && message['subtype'] === 'ui_log',
        )
        .map(
          (message) =>
            (message['data'] as { text?: string } | undefined)?.text ?? '',
        ),
      result: messages.at(-1)!,
      modelCalls: server.requests
        .slice(before)
        .filter((request) => request.body['stream'] === true).length,
    };
  }

  // 【補足】通常のプロンプト: 未対応フックの警告と、turn.complete の note がログに出て、モデルの回答が結果になる。
  it('loads, skips the hooks it cannot run, and shows the note it answers with `by`', async () => {
    const { logs, result } = await headless('Say hi');
    expect(logs).toEqual([
      'Hooks for unsupported events will not run: session.stop, vcs.*',
      'note',
    ]);
    expect(result).toMatchObject({ is_error: false, result: 'Answer' });
  });

  // 【補足】エイリアス /hi でも本来の名前 hello として実行され（'ran hello there'）、モデルは呼ばれない。
  it('runs a command by its alias under its own name, with no model request', async () => {
    const { result, modelCalls } = await headless('/hi there');
    expect(result).toMatchObject({
      is_error: false,
      result: 'ran hello there',
    });
    expect(modelCalls).toBe(0);
  });

  // 【補足】エイリアス theme は組み込みコマンド /theme と同名。ヘッドレスでは組み込みが使えなくても名前は予約されたままで、
  // Mod のコマンドに横取りされず「このモードでは未対応」のエラーになる。
  it('keeps a built-in primary name reserved when the built-in is unavailable', async () => {
    const { result, modelCalls } = await headless('/theme');
    expect(result).toMatchObject({
      is_error: true,
      error: { message: 'The command "/theme" is not supported in this mode.' },
    });
    expect(modelCalls).toBe(0);
  });

  // 【補足】端末専用（isTerminalOnly）の /pane はヘッドレスでは拒否され、普通のテキストとしてモデルへ送られもしない。
  it('refuses a terminal-only command instead of sending it to the model', async () => {
    const { result, modelCalls } = await headless('/pane');
    expect(result).toMatchObject({
      is_error: true,
      error: { message: 'The command "/pane" is not supported in this mode.' },
    });
    expect(modelCalls).toBe(0);
  });
});
