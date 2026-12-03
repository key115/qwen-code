/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TUI の入力欄（composer / エディター）のキー操作が、Ink と OpenTUI の
// どちらのレンダラーでも同じ結果になること（パリティ）を確かめる E2E テスト群。
// 確認する操作の例:
//   - カーソル移動（Home、Ctrl+A、単語移動、絵文字や結合文字を含む Unicode）と行削除（Ctrl+K / Ctrl+U）
//   - Undo / Redo、プロンプト履歴（Ctrl+P / Ctrl+N）、逆方向検索（Ctrl+R）
//   - 外部エディター（Ctrl+X で $VISUAL を起動）、シェルモード（! で始める）の履歴と永続化
//   - Ctrl+C / Ctrl+D の「1 回目はクリア・キャンセル、時間内の 2 回目で終了」という二度押し仕様
//   - Vim モード、/permissions ダイアログ内の入力欄
// 検証方法は「入力欄を操作して Enter → 偽モデルに届いた user テキストが期待どおりか」が中心で、
// 画面（フレーム）・入力履歴・リクエスト・ビルドのハッシュなどを証跡として .qwen/e2e-tests/ に残す。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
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
import { InteractiveSession } from './interactive-session.js';
import {
  startFakeOpenAIServer,
  fakeToolCall,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { pickE2eRenderer, resolveE2eCliCommand } from '../renderer-matrix.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { createUntil } from './wait.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const renderer = pickE2eRenderer();
const runtime = resolveE2eCliCommand(renderer);
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const sha = (bytes: string | Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
// 【補足】端末がキー入力として送るエスケープシーケンス。矢印キー・Home/End は ANSI の CSI シーケンス、
// undo は Ctrl+Z（'\x1a'）、editor は Ctrl+X（'\x18'）。
const keys = {
  left: '\x1b[D',
  right: '\x1b[C',
  up: '\x1b[A',
  down: '\x1b[B',
  home: '\x1b[H',
  end: '\x1b[F',
  undo: '\x1a',
  // modifyOtherKeys is decoded by both renderers without Kitty negotiation.
  // modifyOtherKeys 形式（xterm の拡張キー表現）は、Kitty キーボードプロトコルのネゴシエーションなしで
  // 両方のレンダラーが解釈できる。
  // 【補足】'\x1b[27;6;122~' は「修飾 6 = Ctrl+Shift、文字コード 122 = 'z'」つまり Ctrl+Shift+Z（Redo）。
  redo: '\x1b[27;6;122~',
  editor: '\x18',
};

// 【補足】条件待ちの既定上限は 12 秒（CI の速度に応じて伸縮。./wait.ts 参照）。
const until = createUntil(12_000);

// 【補足】偽サーバーが最後に受け取ったリクエストから、最後の user メッセージの本文を取り出す
// （<system-reminder> だけのパートは除く）。「入力欄で編集した結果がそのままモデルに届いたか」を見るのに使う。
// `'role' in value` は型ガードの一種で、unknown 型の値にそのプロパティがあると TypeScript に伝える。
function lastUser(server: FakeOpenAIServer): string {
  const messages = server.requests.at(-1)?.body['messages'];
  if (!Array.isArray(messages)) throw new Error('missing wire messages');
  const message = messages.findLast(
    (value: unknown) =>
      typeof value === 'object' &&
      value !== null &&
      'role' in value &&
      value.role === 'user',
  );
  if (!message || typeof message !== 'object' || !('content' in message))
    throw new Error('missing user content');
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) throw new Error('unknown user content');
  return message.content
    .filter((part: { type?: string }) => part.type === 'text')
    .map((part: { text?: string }) => part.text ?? '')
    .filter(
      (text: string) =>
        !/^<system-reminder>[\s\S]*<\/system-reminder>$/.test(text.trim()),
    )
    .join('');
}

// 【補足】各シナリオ本体に渡される道具一式:
//   session / server: 起動中の TUI と偽モデル
//   editorLog / ownedTemp / sentinel: 外部エディターのログ、TUI 用の一時ディレクトリ、実行されてはいけないコマンドの痕跡ファイル
//   release: 保留中のモデル応答を再開する、restart: 同じ環境で TUI を再起動する
//   control: 偽エディターの振る舞いを切り替える、frame: 現在の画面を取得して証跡に記録する
//   press / type / paste: キー送信・1 文字ずつ入力・ブラケットペースト
//   submit: Enter（または指定キー）で送信し、モデルに expected が届いたことを確認する
type Context = {
  session: InteractiveSession;
  server: FakeOpenAIServer;
  editorLog: string;
  workspace: string;
  ownedTemp: string;
  sentinel: string;
  release: () => void;
  restart: () => Promise<InteractiveSession>;
  control: (value: Record<string, unknown>) => void;
  frame: (name: string) => Promise<string>;
  press: (sequence: string, settle?: boolean) => Promise<void>;
  type: (value: string) => Promise<void>;
  paste: (value: string) => Promise<void>;
  submit: (expected: string, sequence?: string) => Promise<void>;
};

// 【補足】全テスト共通の土台。隔離環境で TUI を起動し、run(context) にシナリオ本体を実行させ、
// 成否にかかわらず証跡を保存して後片付けする。
//   cols: 端末の桁数（折り返し位置に影響する）
//   responseMode: 偽モデルの 1 回目の応答
//     'normal'       … `U2B_REPLY_<番号>` を返すだけ
//     'held'         … HELD_HEAD を 1 チャンク送った後、release() まで保留（ストリーミング中の操作用）
//     'confirmation' … シェルコマンドのツール呼び出しを返し、承認ダイアログを出させる
//                      （コマンドは sentinel ファイルを作るので、実行されたら検出できる）
async function scenario(
  name: string,
  run: (context: Context) => Promise<void>,
  cols = 100,
  responseMode: 'normal' | 'held' | 'confirmation' = 'normal',
) {
  // 【補足】QWEN_TEST_EXPECTED_HEAD が指定されていれば、検証対象のコミットと一致するか確認する
  // （証跡がどのソースに対するものかを保証するため）。
  const expectedHead = process.env['QWEN_TEST_EXPECTED_HEAD'];
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  if (expectedHead) expect(head).toBe(expectedHead);
  const out =
    process.env['QWEN_TUI_ACCEPTANCE_OUT'] ??
    join(root, '.qwen/e2e-tests/tui-editor-parity');
  mkdirSync(out, { recursive: true });
  const evidence = mkdtempSync(
    join(out, `editor-${runtime}-${renderer}-${name}-`),
  );
  const scratch = mkdtempSync(join(tmpdir(), 'qwen-editor-parity-'));
  const workspace = join(scratch, 'workspace');
  const home = join(scratch, 'qwen-home');
  const runtimeDir = join(scratch, 'runtime');
  const system = join(scratch, 'system.json');
  const defaults = join(scratch, 'defaults.json');
  const temp = join(scratch, 'temp');
  for (const dir of [workspace, home, runtimeDir, temp]) mkdirSync(dir);
  // 【補足】偽の外部エディター（fixtures/owned-editor.mjs）を一時ディレクトリにコピーし、実行権限を付ける。
  // 制御ファイル（editor-control.json）の behavior に従って、内容を書き換える / 変更しない /
  // 非ゼロ終了 / シグナルで終了 / 遅延してから書き換える、のいずれかを行い、起動記録をログに残す。
  const editor = join(scratch, 'owned-editor.mjs');
  copyFileSync(join(here, 'fixtures/owned-editor.mjs'), editor);
  chmodSync(editor, 0o700);
  const controlFile = join(scratch, 'editor-control.json');
  const editorLog = join(scratch, 'editor.jsonl');
  const sentinel = join(scratch, 'must-not-execute');
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  json(controlFile, { behavior: 'changed' });
  json(join(home, 'settings.json'), {
    security: {
      auth: { selectedType: 'openai' },
      folderTrust: { enabled: false },
    },
    general: { enableAutoUpdate: false, showSessionRecap: false },
    ui: { enableFollowupSuggestions: false },
    memory: E2E_MEMORY_SETTINGS_DEFAULTS,
  });
  // 【補足】証跡用: ラベル付きの画面スナップショットと、送ったキー入力の時系列。
  const frames: Record<string, string> = {};
  const inputs: Array<{ kind: string; value: string; atMs: number }> = [];
  let session: InteractiveSession | undefined;
  let server: FakeOpenAIServer | undefined;
  let failure: string | undefined;
  // 【補足】submit() が成功した回数。偽モデルの応答 `U2B_REPLY_<番号>` とリクエスト件数の照合に使う。
  let submittedCount = 0;
  const closedSessions: Array<
    { exitCode: number; signal?: number } | undefined
  > = [];
  const cleanupErrors: string[] = [];
  const frame = async (label: string) => {
    const value = await session!.viewport();
    frames[label] = value;
    return value;
  };
  // 【補足】キー列をまとめて送る。settle=true なら前後で画面が落ち着くのを待つ。
  // 二度押しの時間窓（約 1 秒）を測るケースでは settle=false にして待ち時間を入れない。
  const press = async (value: string, settle = true) => {
    if (settle) await session!.idle(150, 500);
    inputs.push({ kind: 'key', value, atMs: Date.now() });
    session!.pressKey(value);
    if (settle) await session!.idle(150, 500);
  };
  const type = async (value: string) => {
    await session!.idle(150, 500);
    inputs.push({ kind: 'typed', value, atMs: Date.now() });
    for (const char of value) {
      session!.pressKey(char);
      await sleep(8);
    }
    await session!.idle(150, 500);
  };
  // 【補足】ブラケットペースト（'\x1b[200~' … '\x1b[201~'）で貼り付ける。改行を含むテキストを
  // 送信せずに入力欄へ入れられる。
  const paste = (value: string) => press('\x1b[200~' + value + '\x1b[201~');
  // 【補足】送信して検証する: 送信前のリクエスト数が submittedCount と一致すること → キー送信 →
  // リクエストが 1 件増え、その応答が画面に出ること → 届いた user テキストが expected と完全一致すること。
  const submit = async (expected: string, sequence = '\r') => {
    const before = submittedCount;
    expect(server!.requests).toHaveLength(before);
    await frame(`before-submit-${before}`);
    await press(sequence);
    await until(
      () => server!.requests.length > before,
      'Enter must produce a request',
    );
    await until(
      async () =>
        (await frame(`reply-${before}`)).includes(`U2B_REPLY_${before}`),
      'response must be visible',
    );
    await session!.idle(300, 800);
    expect(server!.requests).toHaveLength(before + 1);
    expect(lastUser(server!)).toBe(expected);
    submittedCount++;
  };
  try {
    json(system, { $version: 4 });
    json(defaults, { $version: 4 });
    server = await startFakeOpenAIServer(({ requestIndex }) => {
      if (requestIndex === 0 && responseMode === 'held')
        return {
          contentChunks: ['HELD_HEAD', 'HELD_TAIL'],
          holdAfterChunks: 1,
          holdUntil: held,
        };
      if (requestIndex === 0 && responseMode === 'confirmation')
        return {
          toolCalls: [
            fakeToolCall(
              'run_shell_command',
              {
                command: `echo UNEXPECTED > '${sentinel}'`,
                description: 'Owned negative side-effect sentinel',
              },
              'editor-confirmation',
            ),
          ],
        };
      return { content: `U2B_REPLY_${requestIndex}` };
    });
    const args = [
      '--auth-type',
      'openai',
      '--openai-api-key',
      'fixture',
      '--openai-base-url',
      server.baseUrl,
      '--model',
      'qwen-vl-baseline',
      '--approval-mode',
      'default',
    ];
    const launch = () =>
      InteractiveSession.start({
        cwd: workspace,
        cols,
        rows: 30,
        inheritEnv: false,
        args,
        env: {
          PATH: process.env['PATH'],
          HOME: scratch,
          QWEN_HOME: home,
          QWEN_RUNTIME_DIR: runtimeDir,
          QWEN_CODE_SYSTEM_SETTINGS_PATH: system,
          QWEN_CODE_SYSTEM_DEFAULTS_PATH: defaults,
          TMPDIR: temp,
          TMP: temp,
          TEMP: temp,
          // 【補足】$VISUAL は $EDITOR より優先される（一般的な Unix の慣習）。EDITOR には存在しない
          // パスを入れておき、もし EDITOR が使われたら起動に失敗して気づけるようにしている。
          VISUAL: editor,
          EDITOR: join(scratch, 'must-not-win'),
          QWEN_U2B_EDITOR_CONTROL: controlFile,
          QWEN_U2B_EDITOR_LOG: editorLog,
          TERM: 'xterm-256color',
          LANG: 'en_US.UTF-8',
          QWEN_CODE_LANG: 'en',
          QWEN_SANDBOX: 'false',
          QWEN_CODE_DISABLE_CRON: '1',
          QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
          QWEN_CODE_MODELS_DEV_REFRESH: 'off',
          NO_PROXY: 'localhost,127.0.0.1',
          no_proxy: 'localhost,127.0.0.1',
        },
      });
    const ready = async () => {
      await until(
        async () => !(await session!.viewport()).includes('Initializing...'),
        'initialization must finish',
      );
      await session!.idle(300, 1_000);
    };
    session = await launch();
    await ready();
    await frame('ready');
    // 【補足】シナリオ本体を実行する。restart() は現在のセッションを閉じて証跡を保存し、
    // 同じ HOME・設定・偽サーバーのまま新しい TUI を起動する（履歴の永続化テスト用）。
    // ownedTemp は realpathSync でシンボリックリンクを解決した実パス（【推測】macOS の /var → /private/var のようなリンクがあっても、エディターが報告する実パスと比較できるようにするため）。
    await run({
      session,
      server,
      editorLog,
      workspace,
      ownedTemp: realpathSync(temp),
      sentinel,
      release,
      restart: async () => {
        await frame('before-restart');
        await session!.close();
        writeFileSync(join(evidence, 'before-restart.ansi'), session!.output());
        closedSessions.push(session!.exitResult());
        session = await launch();
        await ready();
        return session;
      },
      control: (value) => json(controlFile, value),
      frame,
      press,
      type,
      paste,
      submit,
    });
  } catch (error) {
    failure =
      error instanceof Error ? (error.stack ?? error.message) : String(error);
  } finally {
    // 【補足】後片付けの手順を [ラベル, 処理] の配列にして順に実行し、失敗はラベル付きで cleanupErrors に積む。
    // その後、端末出力・画面・入力・リクエスト・ソース/ビルドのハッシュ等を result.json などに保存する。
    release();
    const steps: Array<[string, () => void | Promise<unknown>]> = [
      [
        'capture frame',
        async () => {
          if (session) await frame('final');
        },
      ],
      ['close PTY', async () => session?.close()],
      ['close server', async () => server?.close()],
      [
        'copy editor log',
        () => {
          if (existsSync(editorLog))
            copyFileSync(editorLog, join(evidence, 'editor.jsonl'));
        },
      ],
      [
        'copy project settings',
        () => {
          const file = join(workspace, '.qwen', 'settings.json');
          if (existsSync(file))
            copyFileSync(file, join(evidence, 'project-settings.json'));
        },
      ],
      [
        'remove scratch',
        () => rmSync(scratch, { recursive: true, force: true }),
      ],
    ];
    for (const [label, cleanup] of steps) {
      try {
        await cleanup();
      } catch (error) {
        cleanupErrors.push(`${label}: ${String(error)}`);
      }
    }
    if (cleanupErrors.length)
      failure = [failure, ...cleanupErrors].filter(Boolean).join('\n');
    if (session)
      writeFileSync(join(evidence, 'terminal.ansi'), session.output());
    json(join(evidence, 'frames.json'), frames);
    json(join(evidence, 'inputs.json'), inputs);
    json(join(evidence, 'requests.json'), server?.requests ?? []);
    json(join(evidence, 'result.json'), {
      result: failure ? 'FAIL' : 'PASS',
      failure,
      cleanup: cleanupErrors.length ? 'FAIL' : 'PASS',
      source: head,
      workingDiffSha256: sha(
        execFileSync('git', ['diff', 'HEAD'], { cwd: root }),
      ),
      bundleSha256: existsSync(join(root, 'dist/cli.js'))
        ? sha(readFileSync(join(root, 'dist/cli.js')))
        : null,
      fixtureSha256: sha(readFileSync(fileURLToPath(import.meta.url))),
      editorFixtureSha256: sha(
        readFileSync(join(here, 'fixtures/owned-editor.mjs')),
      ),
      runtime,
      runtimeVersion: execFileSync(runtime, ['--version'], {
        encoding: 'utf8',
      }).trim(),
      renderer,
      strict: renderer === 'opentui',
      cols,
      terminalUnicodeVersion: '11',
      exitAfterCleanup: session?.exitResult(),
      closedSessions,
    });
  }
  if (failure) throw new Error(failure);
}

// 【補足】単純なカーソル操作のテスト群。複数行テキストを貼り付け、キー操作の後に 'X' を打って送信し、
// X が挿入された位置（＝カーソル位置）と削除結果を確認する。
//   home-multiline     : Home は現在行（2 行目）の先頭へ移動する
//   ctrl-a-idempotent  : Ctrl+A を 2 回押しても前の行には移らない（冪等）
//   ctrl-k-joins-newline: 1 行目の末尾で Ctrl+K（行末まで削除）すると改行が消えて行が結合される
//   ctrl-u-joins-newline: 2 行目の先頭で Ctrl+U（行頭まで削除）すると直前の改行が消えて結合される
//   unicode-caret      : 左キー 1 回で書記素（grapheme）1 つ分戻る。絵文字や結合文字 e+◌́ を壊さない
for (const test of [
  {
    name: 'home-multiline',
    text: 'first\nsecond',
    sequence: keys.home,
    expected: 'first\nXsecond',
  },
  {
    name: 'ctrl-a-idempotent',
    text: 'first\nsecond',
    sequence: '\x01\x01',
    expected: 'first\nXsecond',
  },
  {
    name: 'ctrl-k-joins-newline',
    text: 'first\nsecond',
    sequence: keys.left.repeat(7) + '\x0b',
    expected: 'firstXsecond',
  },
  {
    name: 'ctrl-u-joins-newline',
    text: 'first\nsecond',
    sequence: keys.left.repeat(6) + '\x15',
    expected: 'firstXsecond',
  },
  {
    name: 'unicode-caret',
    text: '甲🙂e\u0301尾',
    sequence: keys.left,
    expected: '甲🙂e\u0301X尾',
  },
]) {
  it(test.name, () =>
    scenario(test.name, async ({ paste, press, type, submit }) => {
      await paste(test.text);
      await press(test.sequence);
      await type('X');
      await submit(test.expected);
    }),
  );
}

// 【補足】単語単位のカーソル移動。漢字・絵文字・句読点・改行が混ざったテキストで、
// Ctrl+←/→（'\x1b[1;5D/C'）、Alt+←/→（'\x1b[1;3D/C'）、Meta+b / Meta+f（'\x1bb' / '\x1bf'、Emacs 風）を
// 試し、移動後に挿入した WORD_MARK の位置が期待するコードポイント位置（index）になることを確認する。
// fromStart=true のときは先に左キーで先頭まで戻してから右方向に移動する。
// `[...mixed]` は文字列をコードポイント単位の配列にする書き方（絵文字が 2 つに割れない）。
it('word-movement-cjk-punctuation-newline', () =>
  scenario(
    'word-movement-cjk-punctuation-newline',
    async ({ paste, press, type, submit }) => {
      const mixed = 'alpha,甲乙🙂 beta.gamma\n下一段 zeta';
      for (const [sequence, fromStart, index] of [
        ['\x1b[1;5D', false, 25],
        ['\x1b[1;5D'.repeat(4), false, 20],
        ['\x1b[1;5C', true, 5],
        ['\x1b[1;5C'.repeat(4), true, 10],
        ['\x1b[1;3D'.repeat(2), false, 22],
        ['\x1b[1;3C'.repeat(3), true, 8],
        ['\x1bb'.repeat(4), false, 20],
        ['\x1bf'.repeat(4), true, 10],
      ] as const) {
        await paste(mixed);
        if (fromStart) await press(keys.left.repeat([...mixed].length));
        await press(sequence);
        await type('WORD_MARK');
        const points = [...mixed];
        await submit(
          points.slice(0, index).join('') +
            'WORD_MARK' +
            points.slice(index).join(''),
        );
      }
    },
  ));

// 【補足】Undo / Redo: 'base' と打ち、左へ 1 つ戻って Backspace で 's' を消す（'bae'）。
// Ctrl+Z で 'base' に戻り、さらに Redo（Ctrl+Shift+Z）すれば再び 'bae' になる。
for (const redo of [false, true]) {
  const name = redo ? 'redo-edit' : 'undo-edit';
  it(name, () =>
    scenario(name, async ({ type, press, submit }) => {
      await type('base');
      await press(keys.left);
      await press('\x7f');
      await press(keys.undo);
      if (redo) await press(keys.redo);
      await submit(redo ? 'bae' : 'base');
    }),
  );
}

// 【補足】プロンプト履歴: 2 件送信した後、下書き（DRAFT）を入力中に Ctrl+A（'\x01'、行頭へ）→
// Ctrl+P（'\x10'、前の履歴）で直前の HISTORY_BETA が呼び出される。後半は SUCCESSOR を書きかけで
// 履歴に移動し、Ctrl+E（'\x05'、行末へ）→ Ctrl+N（'\x0e'、次の履歴）で戻ると書きかけの下書きが復元される。
// 【推測】Ctrl+A を先に押すのは、カーソルが先頭にあるときだけ Ctrl+P / Ctrl+N が履歴移動として扱われるため。
it('ordinary-history-restores-draft', () =>
  scenario(
    'ordinary-history-restores-draft',
    async ({ type, press, submit }) => {
      await type('HISTORY_ALPHA');
      await submit('HISTORY_ALPHA');
      await type('HISTORY_BETA');
      await submit('HISTORY_BETA');
      await type('DRAFT');
      await press('\x01');
      await press('\x10');
      await submit('HISTORY_BETA');
      await type('SUCCESSOR');
      await press('\x01');
      await press('\x10');
      await press('\x05');
      await press('\x0e');
      await submit('SUCCESSOR');
    },
  ));

// 【補足】履歴の逆方向検索（Ctrl+R = '\x12'。画面に '(r:)' が出る）の各操作を確認する:
//   1. 検索中に Ctrl+P / Ctrl+N / Shift+↑ / Shift+↓ を押しても、Enter で一致した履歴（SEARCH_BETA）を送信できる。
//   2. Tab（'\t'）や Shift+Tab（'\x1b[Z'）は一致候補を入力欄に取り込むだけで送信しない（続けて追記できる）。
//   3. Esc の直後に Enter（'\x1b\r'）でも一致候補を送信できる。
//   4. 一致しない語で検索して Esc で抜けると、元の下書きとカーソル位置（ORIG|INAL）に戻る。
//   5. 長い候補は 150 文字 + '...' に省略され '→' が付く。Ctrl/Alt+→ で全文展開（'←'）、Ctrl/Alt+← で再び省略。
//      展開・省略の操作ではモデルへのリクエストは発生しない。
it('search-tab-enter-and-escape', () =>
  scenario(
    'search-tab-enter-and-escape',
    async ({ type, press, submit, server, frame }) => {
      await type('SEARCH_ALPHA');
      await submit('SEARCH_ALPHA');
      await type('SEARCH_BETA');
      await submit('SEARCH_BETA');
      for (const sequence of ['\x10', '\x0e', '\x1b[1;2A', '\x1b[1;2B']) {
        await press('\x12');
        await until(
          async () =>
            (await frame('search-live-history'))
              .split('(r:)')
              .at(-1)!
              .includes('SEARCH_BETA'),
          'live prompt history must reach search',
        );
        await press(sequence);
        await submit('SEARCH_BETA');
      }
      await type('ALPHA');
      await press('\x12');
      await sleep(300);
      await frame('search-match');
      await press('\t');
      await type('_TAB_MARKER');
      expect(server.requests).toHaveLength(6);
      await submit('SEARCH_ALPHA_TAB_MARKER');
      await type('BETA');
      await press('\x12');
      await sleep(300);
      await press('\x1b[Z');
      await type('_SHIFT_TAB');
      expect(server.requests).toHaveLength(7);
      await submit('SEARCH_BETA_SHIFT_TAB');
      await type('SEARCH_ALPHA_TAB_MARKER');
      await press('\x12');
      await sleep(300);
      await submit('SEARCH_ALPHA_TAB_MARKER', '\x1b\r');
      await type('ORIGINAL');
      await press(keys.left.repeat(4));
      await press('\x12');
      await type('no-match');
      await press('\x1b');
      await sleep(250);
      await type('X');
      await submit('ORIGXINAL');
      const long = 'LONG_' + 'abcdef'.repeat(24) + '_TAIL_SENTINEL';
      await type(long);
      await submit(long);
      for (const modifier of [5, 3]) {
        await press('\x12');
        const candidate = async (name: string) =>
          (await frame(`search-${modifier}-${name}`)).split('(r:)').at(-1)!;
        await until(
          async () => (await candidate('ready')).includes('→'),
          'long search candidate must expose expand arrow',
        );
        // 【補足】画面上の候補行（'> LONG_' で始まる行とその次の行）をつなげ、
        // 先頭の '> ' と展開/省略の矢印を取り除いた表示テキストを返す。
        const label = (body: string) => {
          const rows = body.split('\n').map((line) => line.trim());
          const start = rows.findIndex((line) => line.startsWith('> LONG_'));
          expect(start).toBeGreaterThanOrEqual(0);
          return rows
            .slice(start, start + 2)
            .join('')
            .replace(/^> /, '')
            .replace(/ [←→]/, '');
        };
        let body = await candidate('collapsed');
        expect(body).not.toContain('TAIL_SENTINEL');
        expect(label(body)).toBe(long.slice(0, 150) + '...');
        const requestCount = server.requests.length;
        await press(`\x1b[1;${modifier}C`);
        body = await candidate('expanded');
        expect(body).toContain('←');
        expect(label(body)).toBe(long);
        await press(`\x1b[1;${modifier}D`);
        body = await candidate('recollapsed');
        expect(body).toContain('→');
        expect(body).not.toContain('TAIL_SENTINEL');
        expect(label(body)).toBe(long.slice(0, 150) + '...');
        expect(server.requests).toHaveLength(requestCount);
        await submit(long);
      }
    },
  ));

// 【補足】外部エディター連携（Ctrl+X）。偽エディターの振る舞いを 5 通りに変えて確認する:
//   changed: 内容を書き換える / unchanged: 変更しない / nonzero: 終了コード 7 / signal: SIGTERM で終了 /
//   delay: 750ms 待ってから書き換える
// 共通の確認事項:
//   - エディターが起動され、端末がエディターに引き渡される（エディターの出力が端末に出る）
//   - 一時ファイルは所有者だけが読み書きできる権限（0600）で、中身は編集前の入力（ORIGINAL）
//   - 一時ファイルは TUI 用の TMPDIR 配下に作られ、終了後にディレクトリごと削除される
//   - 戻った後に端末サイズを変えても TUI が描画を再開し、続けて入力できる
// 送信結果: 書き換えたケースではエディターの内容（CRLF は LF に正規化）+ '_AFTER'、
// それ以外（未変更・異常終了）では元の 'ORIGINAL' + '_AFTER' のまま。
for (const behavior of ['changed', 'unchanged', 'nonzero', 'signal', 'delay']) {
  it(`external-editor-${behavior}`, () =>
    scenario(
      `external-editor-${behavior}`,
      async ({
        type,
        press,
        submit,
        editorLog,
        ownedTemp,
        control,
        session,
        frame,
      }) => {
        control({ behavior });
        await type('ORIGINAL');
        await press(keys.editor);
        await until(() => existsSync(editorLog), 'editor must be invoked');
        if (behavior === 'changed' || behavior === 'delay')
          await until(
            () =>
              readFileSync(editorLog, 'utf8').includes('"phase":"finished"'),
            'editor must finish',
          );
        await session.idle(300, 1_500);
        const log = readFileSync(editorLog, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(session.output()).toContain('OWNED_EDITOR_TERMINAL');
        expect(log[0].mode).toBe(0o600);
        expect(log[0].before).toBe('ORIGINAL');
        const editorTemp = dirname(log[0].realFile);
        expect(dirname(editorTemp)).toBe(ownedTemp);
        await until(
          () => !existsSync(editorTemp),
          'editor temp directory must be removed',
        );
        session.resize(80, 12);
        await session.idle(200, 800);
        await frame('after-resume-resize');
        session.resize(100, 30);
        await session.idle(200, 800);
        await type('_AFTER');
        await submit(
          behavior === 'changed' || behavior === 'delay'
            ? 'EDITOR_RESULT_甲🙂\nNEXT_AFTER'
            : 'ORIGINAL_AFTER',
        );
      },
    ));
}

// 【補足】シェルモードの履歴。'!' を入力するとシェルモードになり、入力はモデルではなくシェルで実行される
// （そのためモデルへのリクエストは 0 件）。手順:
//   1. a・b を追記する 2 つのコマンドを実行 → 内容 'ab'
//   2. ↑ で直近のシェルコマンド（b）を呼び戻して実行 → 'abb'
//   3. TUI を再起動し、シェルモードで ↑ を 2 回 → 最も古いコマンド（a）が出る → 'abba'
// 3. で 2 回目に a が出るのは、履歴が再起動後も保存されており、重複（b の 2 回目）がまとめられているため。
// シェル履歴はプロンプト履歴とは別の「ドメイン」として管理される。
it('shell-history-domain-and-persistence', () =>
  scenario(
    'shell-history-domain-and-persistence',
    async ({ type, press, server, workspace, restart, frame }) => {
      const output = join(workspace, 'shell-history-owned.txt');
      const first = `printf a >> '${output}'`;
      const second = `printf b >> '${output}'`;
      const contents = () =>
        existsSync(output) ? readFileSync(output, 'utf8') : '';
      await type('!');
      await type(first);
      await press('\r');
      await until(() => contents() === 'a', 'first shell command executes');
      await type(second);
      await press('\r');
      await until(() => contents() === 'ab', 'second shell command executes');
      await press(keys.up);
      await frame('shell-recalled');
      await press('\r');
      await until(
        () => contents() === 'abb',
        'Up recalls newest shell command',
      );
      await restart();
      await type('!');
      await press(keys.up);
      await press(keys.up);
      await frame('shell-persisted-oldest');
      await press('\r');
      await until(
        () => contents() === 'abba',
        'shell history survives restart and deduplicates',
      );
      expect(server.requests).toHaveLength(0);
    },
  ));

// 【補足】入力欄が空でないときの Ctrl+D（'\x04'）は「カーソル位置の 1 文字を削除」であり、終了しない。
// 'ABCD' で左に 2 つ戻って 2 回押すと C と D が消えて 'AB' になる。
it('ctrl-d-nonempty-does-not-exit', () =>
  scenario(
    'ctrl-d-nonempty-does-not-exit',
    async ({ type, press, submit, session, frame }) => {
      await type('ABCD');
      await press(keys.left.repeat(2));
      await press('\x04');
      await frame('after-first-ctrl-d');
      expect(session.exitResult()).toBeUndefined();
      await press('\x04');
      await frame('after-second-ctrl-d');
      expect(session.exitResult()).toBeUndefined();
      await submit('AB');
    },
  ));

// 【補足】Ctrl+C の二度押し: 1 回目は入力欄をクリアするだけで終了しない（700ms 以内に描画されること）。
// 1 回目から 1000ms の時間窓（Ink の仕様）内に 2 回目を押すと終了コード 0 で終了する。
it('ctrl-c-clear-then-exit', () =>
  scenario(
    'ctrl-c-clear-then-exit',
    async ({ type, press, frame, session, server }) => {
      await type('DRAFT');
      expect(await frame('before-clear')).toContain('DRAFT');
      const firstKeyAt = Date.now();
      await press('\x03', false);
      let cleared = false;
      while (Date.now() - firstKeyAt < 700) {
        expect(session.exitResult()).toBeUndefined();
        const screen = await frame('after-clear');
        if (!screen.includes('DRAFT') && screen.includes('Type your message')) {
          cleared = true;
          break;
        }
        await sleep(20);
      }
      expect(cleared, 'clear must render within the bounded 700ms sample').toBe(
        true,
      );
      expect(
        Date.now() - firstKeyAt,
        'second key must stay inside Ink’s 1000ms window',
      ).toBeLessThan(850);
      await press('\x03', false);
      await until(
        () => session.exitResult() !== undefined,
        'second Ctrl+C must exit',
      );
      expect(session.exitResult()?.exitCode).toBe(0);
      expect(server.requests).toHaveLength(0);
    },
  ));

// 【補足】モデル応答のストリーミング中（responseMode='held' で保留中）に Ctrl+C / Ctrl+D を押す:
//   c: 1 回目で応答をキャンセルし（終了しない）、時間窓内の 2 回目で終了する。
//   d: 1 回目で応答をキャンセルし、送ったプロンプトが入力欄に戻る。入力欄が空でない間の Ctrl+D は
//      何もしない（行末なので削除する文字もない）。Backspace で空にしてから 2 回押すと終了する。
// どちらもモデルへのリクエストは最初の 1 件だけ。
// `as const` を付けると配列要素の型が string ではなく 'c' | 'd' のリテラル型になる。
for (const key of ['c', 'd'] as const) {
  it(`streaming-cancel-${key}`, () =>
    scenario(
      `streaming-cancel-${key}`,
      async ({ type, press, frame, session, server, release }) => {
        await type('CANCEL_ORIGINAL');
        await press('\r');
        await until(
          async () => (await frame('held')).includes('HELD_HEAD'),
          'held model output',
        );
        expect(server.requests).toHaveLength(1);
        expect(lastUser(server)).toBe('CANCEL_ORIGINAL');
        const first = Date.now();
        await press(key === 'c' ? '\x03' : '\x04', false);
        if (key === 'c') {
          await sleep(180);
          expect(session.exitResult()).toBeUndefined();
          await frame('cancelled');
          expect(Date.now() - first).toBeLessThan(850);
          await press('\x03', false);
        } else {
          await until(
            async () => /^> CANCEL_ORIGINAL\s*$/m.test(await frame('restored')),
            'cancelled prompt returns to composer',
          );
          release();
          await press('\x04');
          expect(session.exitResult()).toBeUndefined();
          expect(await frame('restored-d-noop')).toMatch(
            /^> CANCEL_ORIGINAL\s*$/m,
          );
          await press('\x7f'.repeat('CANCEL_ORIGINAL'.length));
          await until(
            async () => /^>\s+Type your message/m.test(await frame('empty')),
            'explicitly clear restored prompt',
          );
          const armed = Date.now();
          await press('\x04', false);
          await sleep(100);
          expect(Date.now() - armed).toBeLessThan(850);
          await press('\x04', false);
        }
        await until(
          () => session.exitResult() !== undefined,
          'second exit key must exit',
        );
        expect(session.exitResult()?.exitCode).toBe(0);
        expect(server.requests).toHaveLength(1);
      },
      100,
      'held',
    ));
}

// 【補足】ツール承認ダイアログ表示中（responseMode='confirmation'）の Ctrl+D → Ctrl+C / Ctrl+D:
// 1 回目の Ctrl+D ではダイアログは閉じず、終了もせず、ツールも実行されない（sentinel ファイルが無い）。
//   c: 続く Ctrl+C でダイアログがキャンセルされ、さらにもう 1 回の Ctrl+C で終了する。
//   d: 時間窓内の 2 回目の Ctrl+D で終了する。
// 最後まで sentinel が作られない＝承認していないコマンドが実行されていないことを確認する。
for (const key of ['c', 'd'] as const) {
  it(`confirmation-d-then-${key}`, () =>
    scenario(
      `confirmation-d-then-${key}`,
      async ({ type, press, frame, session, server, sentinel }) => {
        await type('CONFIRMATION_REQUEST');
        await press('\r');
        const pending = /Yes, allow once|Allow once/;
        await until(
          async () => pending.test(await frame('pending')),
          'owned tool approval must be visible',
        );
        const firstD = Date.now();
        await press('\x04', false);
        await sleep(150);
        expect(session.exitResult()).toBeUndefined();
        expect(await frame('d-keeps-confirmation')).toMatch(pending);
        expect(server.requests).toHaveLength(1);
        expect(existsSync(sentinel)).toBe(false);
        if (key === 'c') {
          const firstC = Date.now();
          await press('\x03', false);
          while (
            Date.now() - firstC < 650 &&
            pending.test(await frame('c-cancels'))
          )
            await sleep(20);
          expect(await frame('after-c')).not.toMatch(pending);
          expect(Date.now() - firstC).toBeLessThan(850);
          await press('\x03', false);
        } else {
          expect(Date.now() - firstD).toBeLessThan(850);
          await press('\x04', false);
        }
        await until(
          () => session.exitResult() !== undefined,
          'confirmation second key must exit',
        );
        expect(session.exitResult()?.exitCode).toBe(0);
        expect(existsSync(sentinel)).toBe(false);
      },
      100,
      'confirmation',
    ));
}

// 【補足】/vim コマンドで Vim モードを有効にし、NORMAL モードの表示を確認する共通処理（モデルは呼ばない）。
async function enableVim(context: Context) {
  await context.type('/vim');
  await context.press('\r');
  await context.session.waitFor('Entered Vim mode.', 12_000);
  await context.session.waitForScreen(
    (screen) => screen.includes('-- NORMAL --'),
    '-- NORMAL --',
    12_000,
  );
  await context.frame('vim-enabled');
  expect(context.server.requests).toHaveLength(0);
}

// 【補足】Vim の回数付き削除 '2dw'（2 単語削除）。キーを 1 つずつ送る場合（paced）と、
// 1 回の書き込みでまとめて届く場合（single-write）の両方で 'one two three' → 'three' になることを確認する。
// 端末入力は分割されて届くこともまとめて届くこともあるので、どちらでも同じ解釈になる必要がある。
for (const paced of [false, true]) {
  const name = `vim-counted-delete-${paced ? 'paced' : 'single-write'}`;
  it(name, () =>
    scenario(name, async (context) => {
      await enableVim(context);
      await context.press('i');
      await context.session.waitForScreen(
        (screen) => screen.includes('-- INSERT --'),
        '-- INSERT --',
        12_000,
      );
      await context.type('one two three');
      await context.press('\x1b');
      await context.session.waitForScreen(
        (screen) => screen.includes('-- NORMAL --'),
        '-- NORMAL --',
        12_000,
      );
      await context.press('0');
      if (paced) for (const key of '2dw') await context.press(key);
      else await context.press('2dw');
      expect(await context.frame('after-counted-delete')).toMatch(/>\s*three/);
      await context.submit('three');
      expect(context.server.requests).toHaveLength(1);
    }),
  );
}

// 【補足】Vim で次の 1 文字を待つコマンド（r: 置換、f/F/t/T: 文字検索）の直後の Enter は、
// その「待っている文字」として消費され、送信にはならない。下書きはそのまま残り、リクエストも発生しない。
it('vim-pending-character-keeps-enter-and-draft', () =>
  scenario('vim-pending-character-keeps-enter-and-draft', async (context) => {
    await enableVim(context);
    await context.press('i');
    await context.type('pending draft');
    await context.press('\x1b');
    await context.session.waitForScreen(
      (screen) => screen.includes('-- NORMAL --'),
      '-- NORMAL --',
      12_000,
    );
    for (const command of ['r', 'f', 'F', 't', 'T']) {
      await context.press(command + '\r');
      expect(await context.frame(`pending-${command}`)).toContain(
        'pending draft',
      );
      expect(context.server.requests).toHaveLength(0);
      await context.press('\x1b');
    }
    await context.submit('pending draft');
    expect(context.server.requests).toHaveLength(1);
  }));

// 【補足】Vim の INSERT モードでは Ctrl+K / Ctrl+U / Ctrl+X を押しても、行削除や外部エディター起動は
// 行われない（エディターのログも作られない）。その後 /vim をもう一度実行すると Vim モードが解除され、
// 通常の入力・送信に戻る。
it('vim-insert-controls-and-disable', () =>
  scenario('vim-insert-controls-and-disable', async (context) => {
    await enableVim(context);
    await context.press('i');
    await context.type('甲🙂tail');
    // Ink's Vim INSERT dispatcher consumes these without readline kill/editor actions.
    // Ink の Vim INSERT モードのディスパッチャーは、これらのキーを readline 風の行削除やエディター起動を
    // 行わずに消費する。
    await context.press('\x0b\x15\x18');
    expect(await context.frame('insert-controls')).toContain('甲🙂tail');
    expect(existsSync(context.editorLog)).toBe(false);
    await context.submit('甲🙂tail');
    await context.type('/vim');
    await context.press('\r');
    await context.session.waitFor('Exited Vim mode.', 12_000);
    await context.type('ordinary again');
    await context.submit('ordinary again');
    expect(context.server.requests).toHaveLength(2);
  }));

// 【補足】/permissions ダイアログ内の入力欄の編集とパス補完（モデルは一切呼ばない）:
//   1. 「Add a new rule」で 'Bash(lx)' を貼り付け、← → Backspace → 's' と編集して 'Bash(ls)' にし、保存先を選ぶ。
//      ワークスペースの .qwen/settings.json の permissions.allow が正確に ['Bash(ls)'] になる（途中の値が残らない）。
//   2. Tab で「ワークスペース（ディレクトリ）」タブに移り、「Add directory」でパスを入力すると補完候補が出る。
//      候補は可視ディレクトリ（alpha/）だけで、隠しディレクトリや通常ファイルは出ない。
//   3. 候補を選んで確定すると context.includeDirectories にその実パスだけが保存され、先に保存したルールも残っている。
//   4. もう一度フォームを開いて Esc でキャンセルすると、設定ファイルは 1 バイトも変わらない。
it(
  'permissions-edits-and-completes-without-model',
  () =>
    scenario(
      'permissions-edits-and-completes-without-model',
      async ({
        session,
        server,
        workspace,
        ownedTemp,
        type,
        press,
        paste,
        frame,
      }) => {
        const settingsFile = join(workspace, '.qwen', 'settings.json');
        const settings = () =>
          JSON.parse(readFileSync(settingsFile, 'utf8')) as {
            permissions?: { allow?: string[] };
            context?: { includeDirectories?: string[] };
          };
        const parent = join(ownedTemp, 'permission-parent');
        mkdirSync(parent);
        mkdirSync(join(parent, 'alpha'));
        mkdirSync(join(parent, '.hidden'));
        writeFileSync(join(parent, 'ordinary.txt'), 'fixture');
        await until(
          async () =>
            (await frame('permissions-ready')).includes('Type your message'),
          'composer ready',
        );
        await type('/permissions');
        await press('\r');
        await until(
          async () =>
            (await frame('permissions-list')).includes('Add a new rule'),
          'permission list',
        );
        await press('\r');
        await until(
          async () =>
            (await frame('rule-input')).includes('Enter permission rule'),
          'rule input',
        );
        await paste('Bash(lx)');
        await press(keys.left);
        await press('\x7f');
        await type('s');
        await press('\r');
        await until(
          async () =>
            (await frame('scope')).includes('Where should this rule be saved?'),
          'scope',
        );
        await press('\r');
        await until(
          () =>
            existsSync(settingsFile) &&
            settings().permissions?.allow?.includes('Bash(ls)') === true,
          'exact persisted rule',
        );
        expect(settings().permissions?.allow).toEqual(['Bash(ls)']);
        expect(settings().permissions?.allow).not.toContain('Bash(lx)');
        expect(settings().permissions?.allow).not.toContain('Bash(lxs)');
        for (let i = 0; i < 3; i++) await press('\t');
        await until(
          async () => (await frame('workspace-list')).includes('Add directory'),
          'workspace list',
        );
        await press('\r');
        await until(
          async () =>
            (await frame('directory-input')).includes(
              'Enter the path to the directory:',
            ),
          'directory input',
        );
        await paste(parent + '/');
        await until(
          async () => /alpha\/\s+directory/.test(await frame('candidate')),
          'real visible alpha candidate',
        );
        const candidates = await frame('candidate-qualified');
        expect(candidates).not.toMatch(/\.hidden\/\s+directory/);
        expect(candidates).not.toMatch(/ordinary\.txt\/\s+directory/);
        await press('\t');
        await press('\r');
        const selected = realpathSync(join(parent, 'alpha'));
        await until(
          () =>
            settings().context?.includeDirectories?.includes(selected) === true,
          'exact selected directory committed',
        );
        expect(settings().context?.includeDirectories).toEqual([selected]);
        expect(settings().context?.includeDirectories).not.toContain(
          realpathSync(parent),
        );
        // Both writes land in one settings file. Re-read the rule after the
        // directory commit: a commit that rewrote the file from a stale
        // snapshot, or wrote only `context`, would drop it while every
        // context-only assertion below still passed.
        // 2 つの書き込みは同じ設定ファイルに入る。ディレクトリの確定後にルールを読み直す。
        // 古いスナップショットからファイルを書き直したり、`context` だけを書いたりする実装だと、
        // 以下の context だけを見る検査は通ってもルールが消えてしまうため。
        expect(settings().permissions?.allow).toEqual(['Bash(ls)']);
        const beforeCancel = readFileSync(settingsFile, 'utf8');
        await press('\r');
        await until(
          async () =>
            (await frame('cancel-input')).includes(
              'Enter the path to the directory:',
            ),
          'new directory form',
        );
        await paste(join(parent, 'missing'));
        await press('\x1b');
        await until(
          async () => (await frame('cancelled')).includes('Add directory'),
          'cancelled directory form',
        );
        expect(readFileSync(settingsFile, 'utf8')).toBe(beforeCancel);
        await press('\x1b');
        await until(
          async () => (await frame('composer')).includes('Type your message'),
          'composer',
        );
        await type('/quit');
        await press('\r');
        await until(() => session.exitResult() !== undefined, 'natural quit');
        expect(session.exitResult()?.exitCode).toBe(0);
        expect(session.exitResult()?.signal ?? 0).toBe(0);
        expect(server.requests).toHaveLength(0);
      },
    ),
  90_000,
);

// 【補足】/permissions のルール入力欄での Ctrl+C と Undo:
//   1. 'WebFetch' を貼り付ける → Ctrl+C で入力欄だけがクリアされ、「もう一度押すと終了」の案内が出る（終了はしない）。
//   2. Ctrl+Z（Undo）で 'WebFetch' 全体が元に戻る。
//   3. 案内が消える（二度押しの時間窓が切れる）のを待ってから再び Ctrl+C でクリアし、'Read' を保存する。
// 入力欄の行は桁位置まで正規表現で厳密に照合し、レイアウト崩れ（余計な 1 桁）も検出する。
it(
  'permissions-clear-undo-replace-without-model',
  () =>
    scenario(
      'permissions-clear-undo-replace-without-model',
      async ({ session, server, workspace, type, press, paste, frame }) => {
        const settingsFile = join(workspace, '.qwen', 'settings.json');
        const settings = () =>
          JSON.parse(readFileSync(settingsFile, 'utf8')) as {
            permissions?: { allow?: string[] };
          };
        const exitHint = 'Press Ctrl+C again to exit.';
        // The value arm is column-exact at the scenario's pinned cols: 100.
        // Ink spends two columns on its `> ` prefix, so its padding run is 79
        // where OpenTUI's is 81 (caret cell included). A `[ \t]*` here would
        // absorb a phantom column from an unguarded empty caret segment — the
        // layout regression this case exists to catch. Only the whitespace
        // outside the frame stays tolerant: ink trims the row tail, OpenTUI
        // pads it to the terminal.
        //
        // 日本語
        // 値の部分は、このシナリオで固定した 100 桁において桁単位で厳密に照合する。
        // Ink は `> ` の接頭辞に 2 桁使うので空白の並びは 79 桁、OpenTUI は 81 桁（キャレットのセルを含む）。
        // ここを `[ \t]*` にしてしまうと、空のキャレット部分が余計な 1 桁を描いてしまうレイアウトの
        // リグレッション（このケースが捕まえたいもの）を吸収して見逃してしまう。
        // 枠の外側の空白だけは寛容にしておく。Ink は行末を切り詰め、OpenTUI は端末幅まで空白で埋めるため。
        const originalRuleRow =
          renderer === 'ink'
            ? /^[ \t]*│[ \t]*│ > WebFetch {79}│[ \t]*│[ \t]*$/m
            : /^[ \t]*│[ \t]*│ WebFetch {81}│[ \t]*│[ \t]*$/m;
        await until(
          async () =>
            (await frame('clear-ready')).includes('Type your message'),
          'composer ready',
        );
        await type('/permissions');
        await press('\r');
        await until(
          async () => (await frame('clear-list')).includes('Add a new rule'),
          'permission list',
        );
        await press('\r');
        await until(
          async () =>
            (await frame('clear-input')).includes('Enter permission rule…'),
          'rule field',
        );
        await paste('WebFetch');
        await until(
          async () => originalRuleRow.test(await frame('clear-before')),
          'exact original rule',
        );
        await press('\x03');
        await until(async () => {
          const screen = await frame('clear-empty');
          return (
            screen.includes('Enter permission rule…') &&
            screen.includes(exitHint)
          );
        }, 'first C clears the field while global exit remains armed');
        expect(session.exitResult()).toBeUndefined();
        await press(keys.undo);
        await until(
          async () => originalRuleRow.test(await frame('clear-undo')),
          'Undo restores the whole original rule',
        );
        // Observe the existing guard expiry before another deliberate clear.
        // Otherwise its second C would correctly confirm process exit.
        // 次の意図的なクリアの前に、既存のガード（二度押しの時間窓）が切れたことを確認する。
        // そうしないと 2 回目の Ctrl+C は（仕様どおり正しく）プロセスの終了として扱われてしまう。
        await until(
          async () => !(await frame('clear-expired')).includes(exitHint),
          'first C guard expires before the separate replacement edit',
        );
        await press('\x03');
        await until(
          async () =>
            (await frame('replacement-empty')).includes(
              'Enter permission rule…',
            ),
          'second independent clear',
        );
        expect(session.exitResult()).toBeUndefined();
        await paste('Read');
        await press('\r');
        await until(
          async () =>
            (await frame('clear-scope')).includes(
              'Where should this rule be saved?',
            ),
          'replacement rule scope',
        );
        await press('\r');
        await until(
          () =>
            existsSync(settingsFile) &&
            settings().permissions?.allow?.includes('Read') === true,
          'replacement rule persisted',
        );
        expect(settings().permissions?.allow).toEqual(['Read']);
        await press('\x1b');
        await until(
          async () =>
            (await frame('clear-composer')).includes('Type your message'),
          'composer after Permissions',
        );
        await type('/quit');
        await press('\r');
        await until(() => session.exitResult() !== undefined, 'natural quit');
        expect(session.exitResult()?.exitCode).toBe(0);
        expect(session.exitResult()?.signal ?? 0).toBe(0);
        expect(server.requests).toHaveLength(0);
      },
    ),
  90_000,
);

// 【補足】/permissions の入力欄に値がある状態でも、1000ms 以内の Ctrl+C 二度押しでプロセスが終了すること。
// 入力欄のクリア処理がグローバルな終了キーを横取りしてはいけない、という契約の後半を確認する。
it(
  'permissions-second-control-c-exits-without-model',
  () =>
    scenario(
      'permissions-second-control-c-exits-without-model',
      async ({ session, server, type, press, paste, frame }) => {
        await until(
          async () => (await frame('exit-ready')).includes('Type your message'),
          'composer ready',
        );
        await type('/permissions');
        await press('\r');
        await until(
          async () => (await frame('exit-list')).includes('Add a new rule'),
          'permission list',
        );
        await press('\r');
        await until(
          async () =>
            (await frame('exit-input')).includes('Enter permission rule…'),
          'rule field',
        );
        await paste('WebFetch');
        await until(
          async () => (await frame('exit-filled')).includes('WebFetch'),
          'rule field holds the pasted value',
        );
        // The confirming half of the Ctrl+C contract: the field clear must not
        // swallow the process-global key, so a second press inside the 1000 ms
        // guard window still quits. The sibling clear/Undo case pins the first
        // press's placeholder and exit hint; no frame is polled between these
        // two presses because that round-trip can outlast the window.
        //
        // 日本語
        // Ctrl+C の契約の「確定」側: 入力欄のクリアがプロセス全体の終了キーを飲み込んではならず、
        // 1000ms のガード時間窓内に 2 回目を押せば終了する。1 回目のプレースホルダー表示と終了案内は
        // 兄弟ケース（clear/Undo のケース）が固定している。この 2 回の間に画面を確認しないのは、
        // その往復だけで時間窓を超えてしまうことがあるため。
        const firstKeyAt = Date.now();
        await press('\x03', false);
        await sleep(300);
        const secondKeyAt = Date.now();
        expect(secondKeyAt - firstKeyAt).toBeLessThan(1000);
        await press('\x03', false);
        await until(
          () => session.exitResult() !== undefined,
          'second Ctrl+C reaches the global exit owner',
        );
        expect(session.exitResult()?.exitCode).toBe(0);
        expect(session.exitResult()?.signal ?? 0).toBe(0);
        expect(server.requests).toHaveLength(0);
      },
    ),
  90_000,
);
