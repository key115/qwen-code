/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能（extension）を TUI の `/extensions manage` 画面から取得・インストールする
// 一連の流れを、本物の CLI で確認する受け入れ E2E テスト。モデルは一切呼ばれない（リクエスト 0 件を常に確認）。
// 流れ:
//   1. 一時ディレクトリに Claude 形式のマーケットプレイス（.claude-plugin/marketplace.json と 2 つのプラグイン）を作る。
//   2. Installed / Discover / Sources タブが空であることを確認する。
//   3. 「Add Marketplace」の入力欄で行編集（Ctrl+K / Ctrl+U / Undo / Redo / Ctrl+C クリア）を試し、
//      Esc でキャンセルすると拡張機能関連の状態ファイルが一切変わらないことを確認する。
//   4. マーケットプレイスのパスを登録し、一覧から owned-command を選んでインストール確認で一度「No」、
//      次に「Yes」を選んでユーザースコープにインストールする。
//   5. CLI を終了・再起動（コールドリロード）し、インストール済み拡張のスラッシュコマンド（/owned-proof）が
//      補完候補に出ること、登録内容が保持されていることを確認する。
// 状態ファイル: marketplaces.json（登録済みマーケットプレイス）、extension-store/state.json（拡張の有効化ポリシー）、
// extension-preferences.json（インストールスコープ）、extension-enablement.json（有効/無効）。
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { startFakeOpenAIServer } from '../fake-openai-server.js';
import { pickE2eRenderer, resolveE2eCliCommand } from '../renderer-matrix.js';
import { InteractiveSession } from './interactive-session.js';
import { createUntil } from './wait.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const renderer = pickE2eRenderer();
const runtime = resolveE2eCliCommand(renderer);
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const until = createUntil(15_000);
/**
 * The framed Sources input row at this session's pinned cols: 120. The value
 * and its padding own 95 columns inside the border, caret cell included, and
 * both renderers pad to that same width — ink trims the row tail, OpenTUI pads
 * it to the terminal, so only the whitespace outside the frame stays tolerant.
 * The value arm must be column-exact: a `[ \t]*` there absorbs the phantom
 * column an unguarded empty caret segment mounts. Reverting the guards shifts
 * `source-undo` from `bZ` to ` bZ` — a leading empty `before` node costs a
 * column, while a trailing empty `after` node collapses to zero. Values are
 * the plain ASCII this scenario types.
 *
 * 日本語
 * このセッションで固定した 120 桁における、枠付きの Sources 入力行。枠線の内側では値とその後ろの空白が
 * キャレットのセルを含めて 95 桁を占め、両方のレンダラーが同じ幅まで空白で埋める。Ink は行末を切り詰め、
 * OpenTUI は端末幅まで埋めるので、枠の外側の空白だけは寛容に扱う。
 * 値の部分は桁単位で厳密でなければならない。`[ \t]*` にすると、ガードされていない空のキャレット部分が
 * 作る余計な 1 桁を吸収してしまう。ガードを元に戻すと `source-undo` の表示が `bZ` から ` bZ` にずれる
 * （先頭側の空の `before` ノードは 1 桁を消費し、末尾側の空の `after` ノードは 0 桁に潰れるため）。
 * 値はこのシナリオで入力する単純な ASCII 文字だけである。
 * 【補足】例: sourceRow('abZ') は「│ > abZ」の後に空白がちょうど 92 個続いて「│」で終わる行にマッチする。
 * 値はそのまま正規表現に埋め込むので、正規表現の特殊文字を含まない ASCII に限っている。
 */
const sourceRow = (value: string) =>
  new RegExp(`^[ \\t]*│ > ${value} {${95 - value.length}}│[ \\t]*$`, 'm');
// 【補足】extension-store/state.json に保存される拡張ごとの有効化ポリシー（このテストで見るフィールドだけ）。
type Policy = {
  name: string;
  defaultActivation: string;
  workspaceOverrides: object;
};

it(`acquires a real source through Discover and cold reload on ${runtime}+${renderer}`, async () => {
  const output =
    process.env['QWEN_TUI_ACCEPTANCE_OUT'] ??
    join(root, '.qwen/e2e-tests/tui-extension-acquisition');
  mkdirSync(output, { recursive: true });
  const evidence = mkdtempSync(
    join(output, `extensions-${runtime}-${renderer}-`),
  );
  const scratch = mkdtempSync(join(tmpdir(), 'qwen-ext-'));
  const home = join(scratch, 'home');
  const workspace = join(scratch, 'workspace');
  const runtimeDir = join(scratch, 'runtime');
  const market = join(scratch, 'market');
  // 【補足】マーケットプレイス配下にファイルを作る。文字列ならそのまま、オブジェクトなら JSON として書く。
  const write = (relative: string, value: unknown) => {
    const file = join(market, relative);
    mkdirSync(dirname(file), { recursive: true });
    if (typeof value === 'string') writeFileSync(file, value);
    else json(file, value);
  };
  // 【補足】プラグインが提供するスラッシュコマンドの定義（YAML フロントマター付き Markdown）。
  // インストール後に /owned-proof として補完候補に出るはず。
  const command =
    '---\ndescription: Owned fixture command\n---\nReply OWNED_EXTENSION_COMMAND_OK\n';
  // 【補足】信頼済みフォルダーの一覧。ワークスペースを事前に信頼済みにして、フォルダー信頼のダイアログを出さない
  // （settings.json で folderTrust を有効にしているため。【推測】未信頼のフォルダーでは拡張機能が読み込まれない）。
  const trust = join(scratch, 'trusted-folders.json');
  const registry = join(home, 'extensions', 'marketplaces.json');
  const state = join(home, 'extension-store', 'state.json');
  const preferences = join(home, 'extensions', 'extension-preferences.json');
  const installed = join(home, 'extensions', 'owned-command');
  const frames: Record<string, string> = {};
  const exits: unknown[] = [];
  const sessions: InteractiveSession[] = [];
  const cleanupErrors: string[] = [];
  const sourceStates: Record<string, Record<string, string | null>> = {};
  // 【補足】拡張機能関連の状態ファイル 4 つの現在の中身（無ければ null）をまとめて取得する。
  // キャンセル操作の前後で比較し、「キャンセルしたら何も書き込まれていない」ことを確かめるのに使う。
  const sourceState = () =>
    Object.fromEntries(
      Object.entries({
        registry,
        state,
        preferences,
        enablement: join(home, 'extensions', 'extension-enablement.json'),
      }).map(([name, file]) => [
        name,
        existsSync(file) ? readFileSync(file, 'utf8') : null,
      ]),
    );
  let session: InteractiveSession | undefined;
  let server: Awaited<ReturnType<typeof startFakeOpenAIServer>> | undefined;
  let failure: unknown;
  // 【補足】state.json から owned-command のポリシーだけを取り出す（未インストールなら空配列）。
  const policies = (): Policy[] =>
    existsSync(state)
      ? Object.values(
          (
            JSON.parse(readFileSync(state, 'utf8')) as {
              extensions: Record<string, Policy>;
            }
          ).extensions,
        ).filter((value) => value.name === 'owned-command')
      : [];
  // 【補足】マーケットプレイスがちょうど 1 件、名前・パス・種類（local）・追加日時付きで登録されていること。
  const checkSource = () => {
    const entries = JSON.parse(readFileSync(registry, 'utf8')) as Array<{
      name: string;
      source: string;
      type: string;
      addedAt: string;
    }>;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      name: 'owned-source-market',
      source: market,
      type: 'local',
    });
    expect(Number.isFinite(Date.parse(entries[0].addedAt))).toBe(true);
  };
  // 【補足】インストール結果の確認: owned-command のマニフェスト（qwen-extension.json）とコマンドファイルが
  // ホームの extensions/ 配下に置かれ、選ばなかった owned-choice は入っていないこと。
  // ポリシーは既定で有効（enabled）・ワークスペースごとの上書きなし、スコープは 'user'。
  // 【補足】Claude 形式のプラグイン（plugin.json）が Qwen の拡張形式（qwen-extension.json）に変換されて保存される点に注目。
  const checkInstalled = () => {
    expect(
      JSON.parse(readFileSync(join(installed, 'qwen-extension.json'), 'utf8')),
    ).toMatchObject({ name: 'owned-command', version: '1.0.0' });
    expect(
      readFileSync(join(installed, 'commands', 'owned-proof.md'), 'utf8'),
    ).toBe(command);
    expect(existsSync(join(home, 'extensions', 'owned-choice'))).toBe(false);
    expect(policies()).toHaveLength(1);
    expect(policies()[0].defaultActivation).toBe('enabled');
    expect(policies()[0].workspaceOverrides).toEqual({});
    expect(
      JSON.parse(readFileSync(preferences, 'utf8')).scopes['owned-command'],
    ).toBe('user');
  };
  // 【補足】画面に text のすべてが出るまで待ち、その画面を label で記録する。
  // 毎回「モデルへのリクエストが 0 件」であることも確認する（拡張の取得は HTTP でモデルを呼ばない）。
  const screen = async (label: string, text: string[]) => {
    await until(async () => {
      frames[label] = await session!.viewport();
      return text.every((part) => frames[label].includes(part));
    }, label);
    expect(server!.requests).toHaveLength(0);
  };
  const key = async (value: string) => {
    await session!.idle(150, 2000);
    session!.pressKey(value);
  };
  const submit = async (value: string) => {
    await session!.idle(150, 2000);
    await session!.send(value);
  };
  // 【補足】Esc で管理画面を閉じて入力欄に戻り、/quit で正常終了させる（終了コード 0）。
  const quit = async (label: string) => {
    await key('\x1b');
    await screen(label + '-composer', ['Type your message']);
    await submit('/quit');
    await until(
      () => session!.exitResult() !== undefined,
      label + '-natural-exit',
    );
    expect(session!.exitResult()).toEqual({ exitCode: 0, signal: 0 });
    exits.push(session!.exitResult());
    await session!.close();
    session = undefined;
  };
  try {
    for (const directory of [home, workspace, runtimeDir, market])
      mkdirSync(directory, { recursive: true });
    // 【補足】マーケットプレイスの定義: 2 つのプラグイン（owned-command はコマンド付き、owned-choice は比較用）。
    write('.claude-plugin/marketplace.json', {
      name: 'owned-source-market',
      owner: { name: 'Owned Fixture' },
      plugins: [
        {
          name: 'owned-command',
          description: 'Owned command plugin',
          source: './plugins/owned-command',
          commands: ['./commands/owned-proof.md'],
        },
        {
          name: 'owned-choice',
          description: 'Owned second choice',
          source: './plugins/owned-choice',
        },
      ],
    });
    for (const name of ['owned-command', 'owned-choice'])
      write(`plugins/${name}/.claude-plugin/plugin.json`, {
        name,
        version: '1.0.0',
      });
    write('plugins/owned-command/commands/owned-proof.md', command);
    json(trust, { [realpathSync(workspace)]: 'TRUST_FOLDER' });
    json(join(scratch, 'system.json'), { $version: 4 });
    json(join(scratch, 'defaults.json'), { $version: 4 });
    json(join(home, 'settings.json'), {
      security: {
        auth: { selectedType: 'openai' },
        folderTrust: { enabled: true },
      },
      general: { enableAutoUpdate: false, showSessionRecap: false },
      ui: { enableFollowupSuggestions: false },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
    });
    // 【補足】偽モデルは呼ばれてはいけない。呼ばれた場合に備えて目立つ文言を返すだけ。
    server = await startFakeOpenAIServer(() => ({
      content: 'UNEXPECTED_ACQUISITION_HTTP',
    }));
    const start = async () => {
      session = await InteractiveSession.start({
        cwd: workspace,
        cols: 120,
        rows: 42,
        inheritEnv: false,
        env: {
          PATH: process.env['PATH'],
          HOME: home,
          USERPROFILE: home,
          QWEN_HOME: home,
          QWEN_RUNTIME_DIR: runtimeDir,
          QWEN_CODE_TRUSTED_FOLDERS_PATH: trust,
          QWEN_CODE_SYSTEM_SETTINGS_PATH: join(scratch, 'system.json'),
          QWEN_CODE_SYSTEM_DEFAULTS_PATH: join(scratch, 'defaults.json'),
          TERM: 'xterm-256color',
          LANG: 'en_US.UTF-8',
          QWEN_CODE_LANG: 'en',
          QWEN_SANDBOX: 'false',
          QWEN_CODE_DISABLE_CRON: '1',
          QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
          QWEN_CODE_MODELS_DEV_REFRESH: 'off',
          QWEN_USAGE_STATISTICS_ENABLED: 'false',
          QWEN_TELEMETRY_ENABLED: 'false',
          NO_PROXY: 'localhost,127.0.0.1',
          no_proxy: 'localhost,127.0.0.1',
        },
        args: [
          '--auth-type',
          'openai',
          '--openai-api-key',
          'fixture',
          '--openai-base-url',
          server!.baseUrl,
          '--model',
          'qwen-extension-e2e',
          '--approval-mode',
          'default',
        ],
      });
      sessions.push(session);
      await screen(`startup-${sessions.length}`, ['Type your message']);
    };
    // 【補足】1 回目の起動。管理画面を開き、Tab で Installed → Discover → Sources と移って全部空であることを確認する。
    // 管理画面を開くと state.json と extension-enablement.json が初期値（空）で作られるが、
    // marketplaces.json と preferences は起動直後から変わっていないことも確認する。
    await start();
    sourceStates['startup'] = sourceState();
    await submit('/extensions manage');
    await screen('installed-empty', ['Installed', 'Discover', 'Sources']);
    await key('\t');
    await screen('discover-empty', ['No extensions discovered.']);
    await key('\t');
    await screen('sources-empty', ['No marketplaces added yet.']);
    await until(() => {
      const current = sourceState();
      return current['state'] !== null && current['enablement'] !== null;
    }, 'initial extension authority');
    sourceStates['pre-add'] = sourceState();
    expect(JSON.parse(sourceStates['pre-add']['state']!)).toMatchObject({
      version: 2,
      generation: 0,
      extensions: {},
    });
    expect(JSON.parse(sourceStates['pre-add']['state']!).extensions).toEqual(
      {},
    );
    expect(JSON.parse(sourceStates['pre-add']['enablement']!)).toEqual({});
    for (const name of ['registry', 'preferences']) {
      expect(sourceStates['pre-add'][name]).toBe(sourceStates['startup'][name]);
    }
    // 【補足】↓ + Enter で「Add Marketplace」の入力欄を開き、行編集を確認する:
    //   'abc' → ←（c の前へ）→ Ctrl+K（カーソルから行末を削除）→ 'Z' で 'abZ'
    //   Ctrl+A（先頭へ）→ →（a の後へ）→ Ctrl+U（カーソルから行頭を削除）→ 'Q' で 'QbZ'
    await key('\x1b[B');
    await key('\r');
    await screen('source-input', [
      'Add Marketplace',
      'Enter marketplace source (Claude format):',
    ]);
    for (const sequence of ['a', 'b', 'c', '\x1b[D', '\x0b', 'Z'])
      await key(sequence);
    await session!.idle(150, 2000);
    await screen('source-kill-right', ['Add Marketplace', 'abZ']);
    expect(frames['source-kill-right']).toMatch(sourceRow('abZ'));
    for (const sequence of ['\x01', '\x1b[C', '\x15', 'Q']) await key(sequence);
    await session!.idle(150, 2000);
    await screen('source-kill-left', ['Add Marketplace', 'QbZ']);
    expect(frames['source-kill-left']).toMatch(sourceRow('QbZ'));
    // 【補足】Undo / Redo の履歴を確認する:
    //   Ctrl+Z で 'Q' の入力を取り消し 'bZ' → Redo（Ctrl+Shift+Z）で 'QbZ' →
    //   Undo してから 'R' を打つと履歴が分岐して 'RbZ' → その後の Redo は古い分岐を復活させず 'RbZ' のまま。
    for (const [label, sequence, expected] of [
      ['source-undo', '\x1a', sourceRow('bZ')],
      ['source-redo', '\x1b[27;6;122~', sourceRow('QbZ')],
      ['source-history-branch', '\x1aR', sourceRow('RbZ')],
      ['source-no-stale-redo', '\x1b[27;6;122~', sourceRow('RbZ')],
    ] as const) {
      await key(sequence);
      await session!.idle(150, 2000);
      await until(async () => {
        frames[label] = await session!.viewport();
        return (
          frames[label].includes('Add Marketplace') &&
          expected.test(frames[label])
        );
      }, label);
      expect(server!.requests).toHaveLength(0);
    }
    // 【補足】Ctrl+C で入力欄がクリアされ、「もう一度押すと終了」の案内が出る（終了はしない）。
    // 続く Ctrl+Z でクリア前の 'RbZ' に戻る。最後に Esc で追加をキャンセルし、状態ファイルが
    // 管理画面を開いた直後（pre-add）から一切変わっていないことを確認する。
    await key('\x03');
    await until(async () => {
      frames['source-clear-empty'] = await session!.viewport();
      return (
        frames['source-clear-empty'].includes('Add Marketplace') &&
        frames['source-clear-empty'].includes('Press Ctrl+C again to exit.') &&
        sourceRow('').test(frames['source-clear-empty'])
      );
    }, 'source-clear-empty');
    expect(session!.exitResult()).toBeUndefined();
    expect(server!.requests).toHaveLength(0);
    await key('\x1a');
    await until(async () => {
      frames['source-clear-undo'] = await session!.viewport();
      return (
        frames['source-clear-undo'].includes('Add Marketplace') &&
        sourceRow('RbZ').test(frames['source-clear-undo'])
      );
    }, 'source-clear-undo');
    expect(session!.exitResult()).toBeUndefined();
    expect(server!.requests).toHaveLength(0);
    await key('\x1b');
    await screen('source-add-cancelled', ['No marketplaces added yet.']);
    sourceStates['post-cancel'] = sourceState();
    expect(sourceStates['post-cancel']).toEqual(sourceStates['pre-add']);
    // 【補足】もう一度入力欄を開き、今度はマーケットプレイスのパスを送信して登録する。
    // 登録しただけではまだ何もインストールされない。
    await key('\r');
    await screen('source-input-reopened', [
      'Add Marketplace',
      'Enter marketplace source (Claude format):',
    ]);
    await submit(market);
    await screen('source-added', ['Added marketplace "owned-source-market".']);
    checkSource();
    expect(existsSync(installed)).toBe(false);
    // 【補足】登録したマーケットプレイスの詳細 →「Browse extensions (2)」→ 一覧で owned-command を検索・選択し、
    // プラグイン詳細の「Install for you (user scope)」まで進む。
    await key('\x1b[B');
    await key('\r');
    await screen('source-detail', [
      'owned-source-market',
      'Browse extensions (2)',
    ]);
    await key('\r');
    await screen('browse', ['owned-command', 'owned-choice']);
    await submit('owned-command');
    await screen('plugin-detail', ['Install for you (user scope)']);
    // 【補足】インストールの同意ダイアログを開く。ダイアログには拡張名・含まれるコマンド・Yes/No が表示される。
    // 1 回目は ↓ で No を選んで拒否し、何もインストールされない（ファイルもポリシーも無い）ことを確認する。
    // 2 回目は Enter（既定の Yes）で承認し、インストール結果を確認する。
    const consent = async (label: string) => {
      await key('\r');
      await screen(label, [
        'Installing extension "owned-command".',
        'owned-proof',
        'Do you want to continue?',
        'Yes',
        'No',
      ]);
    };
    await consent('deny');
    await key('\x1b[B');
    await key('\r');
    await screen('denied', [
      'Installation cancelled for "owned-command".',
      'Install for you (user scope)',
    ]);
    expect(existsSync(installed)).toBe(false);
    expect(policies()).toEqual([]);
    expect(existsSync(join(home, 'extensions', 'owned-choice'))).toBe(false);
    await consent('approve');
    await key('\r');
    await screen('installed', ['Installed 1 extension(s).']);
    checkInstalled();
    checkSource();
    const persistedSource = readFileSync(registry, 'utf8');
    // 【補足】コールドリロード: CLI を終了して起動し直す。インストール済み一覧・登録内容が保持され、
    // 入力欄で '/owned-pr' と打つと拡張のコマンド（説明文付き）が補完候補に出る。
    // Ctrl+U で入力を消した後、管理画面の Discover には未インストールの owned-choice、
    // Sources には登録済みの local マーケットプレイスが 1 件表示されることを確認する。
    await quit('first');
    await start();
    await submit('/extensions manage');
    await screen('cold-installed', ['Installed', 'owned-command']);
    checkInstalled();
    checkSource();
    expect(readFileSync(registry, 'utf8')).toBe(persistedSource);
    await key('\x1b');
    await screen('completion-composer', ['Type your message']);
    for (const char of '/owned-pr') {
      await key(char);
    }
    await screen('loaded-command-completion', [
      'owned-proof',
      'Owned fixture command',
    ]);
    await key('\x15');
    await screen('completion-cleared', ['Type your message']);
    await submit('/extensions manage');
    await screen('cold-manager', ['Installed', 'owned-command']);
    await key('\t');
    await screen('cold-discover', ['Discover extensions', 'owned-choice']);
    await key('\t');
    await screen('cold-sources', ['Marketplaces (1)', '(local)']);
    // 【補足】最後に、モデルへのリクエストが 0 件、正常終了が 2 回、信頼済みフォルダーの設定が
    // 書き換えられていないことを確認する。
    await quit('cold');
    expect(server.requests).toHaveLength(0);
    expect(exits).toHaveLength(2);
    expect(JSON.parse(readFileSync(trust, 'utf8'))).toEqual({
      [realpathSync(workspace)]: 'TRUST_FOLDER',
    });
  } catch (error) {
    failure = error;
  } finally {
    // 【補足】後片付けと証跡保存。preserve() は各処理の例外を握りつぶさずに cleanupErrors に記録し、
    // 最初の失敗が無ければそれを failure とする（`??=`）。端末出力・リクエスト・画面・状態ファイルを
    // 証跡に保存してから、セッションとサーバーを閉じ、一時ディレクトリが消えたことまで確認する。
    const preserve = async (action: () => unknown) => {
      try {
        await action();
      } catch (error) {
        cleanupErrors.push(String(error));
        failure ??= error;
      }
    };
    for (const [index, active] of sessions.entries())
      await preserve(() =>
        writeFileSync(
          join(evidence, `terminal-${index}.ansi`),
          active.output(),
        ),
      );
    await preserve(() =>
      json(join(evidence, 'requests.json'), server?.requests ?? []),
    );
    await preserve(() => json(join(evidence, 'frames.json'), frames));
    await preserve(() =>
      json(join(evidence, 'source-edit-states.json'), sourceStates),
    );
    const exitBeforeClose = session?.exitResult();
    for (const active of sessions) await preserve(() => active.close());
    await preserve(() => server?.close());
    for (const [name, file] of Object.entries({
      'marketplace.json': join(market, '.claude-plugin', 'marketplace.json'),
      'trusted-folders.json': trust,
      'marketplaces.json': registry,
      'extension-state.json': state,
      'extension-preferences.json': preferences,
      'installed-manifest.json': join(installed, 'qwen-extension.json'),
      'installed-command.md': join(installed, 'commands', 'owned-proof.md'),
    }))
      if (existsSync(file))
        await preserve(() =>
          writeFileSync(join(evidence, name), readFileSync(file)),
        );
    await preserve(() => {
      rmSync(scratch, { recursive: true, force: true });
      expect(existsSync(scratch)).toBe(false);
    });
    await preserve(() =>
      json(join(evidence, 'result.json'), {
        result: failure ? 'FAIL' : 'PASS',
        failure:
          failure instanceof Error
            ? (failure.stack ?? failure.message)
            : failure && String(failure),
        cleanupErrors,
        naturalExits: exits,
        exitBeforeClose,
        scratch,
        scratchRemoved: !existsSync(scratch),
        trustPrecondition:
          'owned workspace TRUST_FOLDER; folder-trust UI not tested',
      }),
    );
  }
  if (failure) throw failure;
}, 120_000);
