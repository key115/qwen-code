/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割:
// ステータスライン（入力欄の下に出る 1〜2 行の情報表示）の「設定 → 表示」の一連の流れが、
// 実際の CLI と端末で正しく動くことを確認する E2E テスト（レンダラー移行時に Ink と OpenTUI で
// 同じ挙動になること＝parity の確認用）。2 種類の設定を it.each で試す:
// - 'command': 外部コマンド（../helpers/statusline-command.mjs）を実行し、その出力をステータスラインに表示する。
//   コマンドには stdin でセッション情報（JSON。型は StatusLineCommandInput）が渡される。
//   色（24 ビット RGB）の保持、2 行までの切り詰め、トークン数の更新、設定ファイルを書き換えないことを検証する。
// - 'preset': 組み込み項目（model など）を選ぶ方式。/statusline ダイアログでの選択・保存・キャンセル・
//   再起動後の保持を検証する。
// 証跡（各画面・入出力・ハッシュ）は .qwen/e2e-tests/tui-migration/（または QWEN_TUI_ACCEPTANCE_OUT）に保存する。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { StatusLineCommandInput } from '../../packages/cli/src/ui/hooks/useStatusLine.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { startFakeOpenAIServer } from '../fake-openai-server.js';
import { pickE2eRenderer, resolveE2eCliCommand } from '../renderer-matrix.js';
import { InteractiveSession } from './interactive-session.js';
import { createUntil } from './wait.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const runtime = resolveE2eCliCommand(pickE2eRenderer());
const renderer = pickE2eRenderer();
const hash = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
// 【補足】POSIX シェル用に単一引用符で囲む（中の ' は '\'' にエスケープ）。コマンド文字列を安全に組み立てるため。
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// 【補足】ディレクトリ配下の全ファイルを [相対パス, SHA-256] の組で名前順に列挙する。
// テスト開始時と終了時の dist/ を比べ、テスト中にビルド成果物が書き換わっていないことを確認するのに使う。
function artifactFiles(
  directory: string,
  prefix = '',
): Array<[string, string]> {
  return readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry): Array<[string, string]> => {
      const path = join(directory, entry.name);
      const name = prefix + entry.name;
      return entry.isDirectory()
        ? artifactFiles(path, name + '/')
        : [[name, hash(readFileSync(path))]];
    });
}

// 【補足】条件が満たされるまで 50ms 間隔で待つ関数（./wait.ts）。待ち時間はローカル 20 秒、CI では 3 倍。
const until = createUntil(20_000);

// 【補足】ステータスラインのコマンドが 1 回実行されるごとにログ（JSONL）へ書く 1 行。
// pid と起動時刻（ps の lstart）、CLI から stdin で受け取った入力 JSON を含む。
interface CommandRecord {
  pid: number;
  started: string;
  input: StatusLineCommandInput;
}

// 【補足】記録されたプロセスがまだ生きていて、かつ同一のコマンドか（PID は再利用されうるので、
// 起動時刻とコマンドライン引数も一致するかで判定する）。ps が失敗＝プロセスが存在しない場合は false。
function sameCommand(record: CommandRecord, script: string): boolean {
  try {
    const started = execFileSync(
      'ps',
      ['-p', String(record.pid), '-o', 'lstart='],
      { encoding: 'utf8' },
    ).trim();
    const args = execFileSync('ps', ['-p', String(record.pid), '-o', 'args='], {
      encoding: 'utf8',
    }).trim();
    return started === record.started && args.includes(script);
  } catch {
    return false;
  }
}

describe.skipIf(process.platform === 'win32')(
  `statusline (${runtime}+${renderer})`,
  () => {
    it.each(['command', 'preset'] as const)(
      'preserves the real %s configuration-to-display cycle',
      async (kind) => {
        // 【補足】準備する主なパス:
        // - scratch: 一時ディレクトリ（realpathSync でシンボリックリンクを解決し、CLI が報告するパスと比較できるようにする）
        // - settings / system / defaults: ユーザー設定・システム設定・システム既定値。最後に内容が変わっていないかを比べる
        // - control: ステータスラインのコマンドが読むフェーズ（A / B）。テストが書き換えて表示の更新を確かめる
        // - log: コマンドの実行記録（JSONL）
        const out =
          process.env['QWEN_TUI_ACCEPTANCE_OUT'] ??
          join(root, '.qwen/e2e-tests/tui-migration');
        mkdirSync(out, { recursive: true });
        const evidence = mkdtempSync(
          join(out, `statusline-${renderer}-${kind}-`),
        );
        const scratch = realpathSync(
          mkdtempSync(join(tmpdir(), 'qwen-statusline-')),
        );
        const cwd = join(scratch, 'workspace');
        const home = join(scratch, 'qwen-home');
        const settings = join(home, 'settings.json');
        const system = join(scratch, 'system.json');
        const defaults = join(scratch, 'defaults.json');
        const control = join(scratch, 'control.json');
        const log = join(scratch, 'command.jsonl');
        const script = join(
          root,
          'integration-tests/helpers/statusline-command.mjs',
        );
        const frames: Record<string, string> = {};
        const exits: unknown[] = [];
        let manifest: Array<[string, string]> | undefined;
        let session: InteractiveSession | undefined;
        let failure: unknown;
        const cleanupErrors: string[] = [];
        let server:
          | Awaited<ReturnType<typeof startFakeOpenAIServer>>
          | undefined;
        // 【補足】以下はテスト内で使う小さなヘルパー群:
        // - records: コマンド実行記録を読む。split 後の最後の要素（末尾改行の後ろ、または書き込み途中の行）は
        //   slice(0, -1) で捨て、壊れた JSON を読まないようにする。
        // - snapshot: 4 つの設定ファイルの現在の中身（無ければ null）。設定が勝手に書き換わっていないかの比較用。
        // - current: 起動中のセッションを返す（無ければ例外）。
        // - visible: 画面の見えている範囲に文字列が現れるまで待つ。待つ間 CLI が終了していないことも確認し、
        //   最後の画面を frames に保存する（証跡用）。
        // - press / type: 出力が落ち着くのを待ってからキーを送る（type は 1 文字ずつ、Enter なし）。
        // - launch: 親の環境を引き継がない最小限の env で CLI を起動し、入力欄が出るまで待つ。
        // - quit: /quit で終了し、終了コード 0 と出力ログを記録してから閉じる。
        // - open: /statusline ダイアログを開く（このときモデルへのリクエストが発生していないことも確認）。
        // - selected: ダイアログの "[x]" / "[ ]" 付きの行を探し、指定項目のチェック状態を検査する。
        const records = (): CommandRecord[] =>
          existsSync(log)
            ? readFileSync(log, 'utf8')
                .split('\n')
                .slice(0, -1)
                .filter(Boolean)
                .map((line) => JSON.parse(line) as CommandRecord)
            : [];
        const snapshot = () =>
          [settings, system, defaults, join(cwd, '.qwen/settings.json')].map(
            (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null),
          );
        const current = () => {
          if (!session) throw new Error('No active statusline test session');
          return session;
        };
        const visible = async (value: string, label: string) =>
          until(async () => {
            expect(current().exitResult()).toBeUndefined();
            frames[label] = await current().viewport();
            return frames[label].includes(value);
          }, `${label}: ${value}`);
        const press = async (key: string) => {
          await current().idle(150, 700);
          current().pressKey(key);
          await current().idle(150, 700);
        };
        const type = async (text: string) => {
          await current().idle(150, 700);
          for (const char of text) {
            current().pressKey(char);
            await sleep(8);
          }
          await current().idle(150, 700);
        };
        let launches = 0;
        const launch = async () => {
          session = await InteractiveSession.start({
            cwd,
            cols: 120,
            rows: 40,
            inheritEnv: false,
            env: {
              PATH: process.env['PATH'],
              HOME: scratch,
              QWEN_HOME: home,
              QWEN_RUNTIME_DIR: join(scratch, 'runtime'),
              QWEN_CODE_SYSTEM_SETTINGS_PATH: system,
              QWEN_CODE_SYSTEM_DEFAULTS_PATH: defaults,
              TERM: 'xterm-256color',
              COLORTERM: 'truecolor',
              LANG: 'en_US.UTF-8',
              QWEN_CODE_LANG: 'en',
              QWEN_SANDBOX: 'false',
              QWEN_CODE_DISABLE_CRON: '1',
              QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
              QWEN_CODE_MODELS_DEV_REFRESH: 'off',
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
              'statusline-model',
              '--approval-mode',
              'default',
            ],
          });
          launches++;
          await visible('Type your message', `ready-${launches}`);
        };
        const quit = async () => {
          await type('/quit ');
          await press('\r');
          await until(
            () => current().exitResult() !== undefined,
            '/quit exits',
          );
          expect(current().exitResult()).toMatchObject({ exitCode: 0 });
          exits.push(current().exitResult());
          writeFileSync(
            join(evidence, `session-${launches}.ansi`),
            current().output(),
          );
          await current().close();
          session = undefined;
        };
        const open = async () => {
          await type('/statusline ');
          await press('\r');
          await visible('Configure Status Line', 'dialog');
          expect(server!.requests).toHaveLength(0);
        };
        const selected = async (label: string, checked: boolean) => {
          const frame = await current().viewport();
          const row = frame
            .split('\n')
            .find((value) => value.includes(label) && /\[[ x]\]/.test(value));
          expect(row).toBeDefined();
          expect(row?.includes('[x]')).toBe(checked);
        };
        try {
          // 【補足】偽サーバーは 13 入力 / 7 出力トークンの使用量付きで応答する。ステータスラインのコマンドに
          // この値が届き、表示が更新されるかを確認するため。
          // ユーザー設定の statusLine は、command なら上記ヘルパーを 1 秒間隔で実行（ユーザーの色指定を尊重）、
          // preset なら model 項目だけを表示する初期状態にする。
          for (const dir of [cwd, home]) mkdirSync(dir, { recursive: true });
          manifest = artifactFiles(join(root, 'dist'));
          json(join(evidence, 'bundle-manifest.json'), manifest);
          server = await startFakeOpenAIServer(() => ({
            content: 'STATUSLINE_REPLY',
            usage: {
              prompt_tokens: 13,
              completion_tokens: 7,
              total_tokens: 20,
            },
          }));
          json(system, { $version: 4 });
          json(defaults, { $version: 4 });
          json(control, { phase: 'A' });
          json(settings, {
            $version: 4,
            security: {
              auth: { selectedType: 'openai' },
              folderTrust: { enabled: false },
            },
            general: { enableAutoUpdate: false, showSessionRecap: false },
            ui: {
              enableFollowupSuggestions: false,
              statusLine:
                kind === 'command'
                  ? {
                      type: 'command',
                      command: `exec ${quote(process.execPath)} ${quote(script)} ${quote(log)} ${quote(control)}`,
                      refreshInterval: 1,
                      respectUserColors: true,
                      hideContextIndicator: true,
                    }
                  : {
                      type: 'preset',
                      items: ['model'],
                      useThemeColors: false,
                      hideContextIndicator: true,
                    },
            },
            memory: E2E_MEMORY_SETTINGS_DEFAULTS,
          });
          const beforeSettings = snapshot();
          await launch();
          // 【補足】command 方式の検証手順:
          // 1. フェーズ A の 2 行が隣り合って表示され、3 行目（STATUS_MUST_CLIP）は表示されない。
          //    1 行目の各セルの色が RGB #C52553 のまま（ユーザーの色指定が保たれる）。
          // 2. コマンドが受け取った入力 JSON（作業ディレクトリ、セッション ID、モデル名、バージョン、トークン数 0）を確認。
          // 3. control を B に書き換えると、定期実行で表示が B に更新される（モデルへのリクエストは 0 件のまま）。
          // 4. プロンプトを送ると、応答後にトークン数（13 / 7）がコマンドに渡り「in=13 out=7」と表示される。
          //    モデルへのリクエストは 1 件で、ユーザーメッセージは入力した文そのもの（system-reminder を除く）。
          // 5. セッション ID は変わらず、設定ファイルは一切書き換えられていない。
          if (kind === 'command') {
            const output = async (phase: string) => {
              await visible(`STATUS_COLOR_${phase}`, `color-${phase}`);
              await visible(`STATUS_SECOND_${phase}`, `second-${phase}`);
              const rows = await current().viewportCells();
              const first = rows.findIndex((row) =>
                row.text.includes(`STATUS_COLOR_${phase}`),
              );
              const second = rows.findIndex((row) =>
                row.text.includes(`STATUS_SECOND_${phase}`),
              );
              expect(first).toBeGreaterThanOrEqual(0);
              expect(second).toBe(first + 1);
              expect(
                rows.some((row) => row.text.includes('STATUS_MUST_CLIP')),
              ).toBe(false);
              const x = rows[first].text.indexOf(`STATUS_COLOR_${phase}`);
              const cells = rows[first].cells.slice(
                x,
                x + `STATUS_COLOR_${phase}`.length,
              );
              expect(cells.map((cell) => cell?.text).join('')).toBe(
                `STATUS_COLOR_${phase}`,
              );
              json(join(evidence, `cells-${phase}.json`), cells);
              for (const cell of cells)
                expect(cell).toMatchObject({
                  fg: 0xc52553,
                  rgb: true,
                  dim: false,
                });
            };
            await output('A');
            await until(() => records().length > 0, 'command receives stdin');
            const initial = records().at(-1)!.input;
            expect(realpathSync(initial.workspace.current_dir)).toBe(cwd);
            expect(initial.session_id).toBeTruthy();
            expect(initial.model.display_name).toContain('statusline-model');
            expect(initial.version).toBe(
              JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
                .version,
            );
            expect(initial.context_window.total_input_tokens).toBe(0);
            json(control, { phase: 'B' });
            await output('B');
            expect(server.requests).toHaveLength(0);
            await type('STATUSLINE_EXACT_REQUEST');
            await press('\r');
            await visible('STATUSLINE_REPLY', 'model-reply');
            await until(
              () =>
                records().some(
                  ({ input }) =>
                    input.context_window.total_input_tokens === 13 &&
                    input.context_window.total_output_tokens === 7,
                ),
              'real metrics reach status command',
            );
            await visible('in=13 out=7', 'updated-usage');
            expect(server.requests).toHaveLength(1);
            const users = (
              server.requests[0].body['messages'] as Array<{
                role: string;
                content: string | Array<{ type: string; text?: string }>;
              }>
            ).filter((message) => message.role === 'user');
            expect(users).toHaveLength(1);
            const parts =
              typeof users[0].content === 'string'
                ? [{ type: 'text', text: users[0].content }]
                : users[0].content;
            expect(
              parts.filter(
                (part) => !part.text?.startsWith('<system-reminder>'),
              ),
            ).toEqual([{ type: 'text', text: 'STATUSLINE_EXACT_REQUEST' }]);
            const updated = records().at(-1)!.input;
            expect(updated.session_id).toBe(initial.session_id);
            expect(updated.context_window.current_usage).toBe(13);
            expect(snapshot()).toEqual(beforeSettings);
          } else {
            // 【補足】preset 方式の検証手順:
            // 1. /statusline ダイアログを開き、Space で「テーマ色を使う」と「total-input-tokens」項目をオンにする
            //    （項目名を入力すると一覧が絞り込まれる）。プレビューにモデル名と「0 total in」が出る。
            // 2. Enter で保存すると、ユーザー設定の ui.statusLine だけが期待どおりに書き換わり、他の設定ファイルは不変。
            // 3. もう一度開いて項目をオフにしてから Esc → Esc でキャンセルすると、設定は保存時のまま。
            //    （1 回目の Esc は絞り込み文字列のクリア、2 回目でダイアログを閉じる）
            // 4. CLI を再起動しても保存内容が表示に反映され、ダイアログ上のチェック状態も保たれている。
            // この間、モデルへのリクエストは 1 件も発生しない。
            await open();
            await selected('Use theme colors', false);
            await press(' ');
            await selected('Use theme colors', true);
            await type('total-input');
            await selected('total-input-tokens', false);
            await press(' ');
            await selected('total-input-tokens', true);
            await visible('Preview', 'preview');
            const preview = (await current().viewport())
              .split('Preview')
              .at(-1);
            expect(preview).toContain('statusline-model');
            expect(preview).toContain('0 total in');
            await press('\r');
            await visible(
              'Status line preset saved to user settings.',
              'saved',
            );
            expect(
              JSON.parse(readFileSync(settings, 'utf8')).ui.statusLine,
            ).toEqual({
              type: 'preset',
              useThemeColors: true,
              items: ['model', 'total-input-tokens'],
              hideContextIndicator: true,
            });
            const saved = snapshot();
            expect(saved.slice(1)).toEqual(beforeSettings.slice(1));
            await open();
            await type('total-input');
            await press(' ');
            await selected('total-input-tokens', false);
            await press('\x1b');
            await visible('Configure Status Line', 'escape-clears');
            await selected('Use theme colors', true);
            await press('\x1b');
            await until(
              async () =>
                !(await current().viewport()).includes('Configure Status Line'),
              'cancel closes dialog',
            );
            expect(snapshot()).toEqual(saved);
            await quit();
            await launch();
            await visible('0 total in', 'restart-persistence');
            await open();
            await selected('Use theme colors', true);
            await type('total-input');
            await selected('total-input-tokens', true);
            await press('\x1b');
            await press('\x1b');
            await until(
              async () =>
                !(await current().viewport()).includes('Configure Status Line'),
              'reopened dialog closes',
            );
            expect(snapshot()).toEqual(saved);
            expect(server.requests).toHaveLength(0);
          }
          // 【補足】通常の /quit 後に、ステータスラインのコマンドの子プロセスが 1 つも残っていないこと。
          // until の第 2 引数は失敗時のエラーメッセージなので、「残ってしまった」という失敗状況を表す文言になっている。
          await quit();
          await until(
            () => records().every((record) => !sameCommand(record, script)),
            'command child survives normal quit',
          );
        } catch (error) {
          failure = error;
        } finally {
          // 【補足】後片付けと証跡の保存。各処理を cleanup() で包み、1 つが失敗しても残りを続行して
          // エラーを cleanupErrors に集める。残った子プロセスは SIGKILL し、dist/ が変わっていないことを確認し、
          // 実行環境の情報（ハッシュ、git の HEAD、未コミット差分のハッシュなど）を result.json に記録する。
          // 最後に、後片付けのエラーがあれば本来の失敗と合わせて投げる。
          const cleanup = async (action: () => void | Promise<void>) => {
            try {
              await action();
            } catch (error) {
              cleanupErrors.push(String(error));
            }
          };
          await cleanup(async () => {
            if (session) {
              frames['final'] = await session.viewport();
              writeFileSync(join(evidence, 'final.ansi'), session.output());
            }
          });
          await cleanup(() => session?.close());
          await cleanup(() => {
            for (const record of records())
              if (sameCommand(record, script))
                process.kill(record.pid, 'SIGKILL');
          });
          await cleanup(() =>
            until(
              () => records().every((record) => !sameCommand(record, script)),
              'command cleanup',
            ),
          );
          await cleanup(() => server?.close());
          await cleanup(() => {
            json(join(evidence, 'command-inputs.json'), records());
            json(join(evidence, 'settings.json'), snapshot());
            json(join(evidence, 'frames.json'), frames);
            json(join(evidence, 'requests.json'), server?.requests ?? []);
            if (manifest)
              expect(artifactFiles(join(root, 'dist'))).toEqual(manifest);
          });
          await cleanup(() =>
            rmSync(scratch, { recursive: true, force: true }),
          );
          json(join(evidence, 'result.json'), {
            status: failure || cleanupErrors.length ? 'FAIL' : 'PASS',
            failure:
              failure instanceof Error ? failure.stack : String(failure ?? ''),
            cleanupErrors,
            exits,
            runtime,
            renderer,
            bundleManifestSha256: manifest && hash(JSON.stringify(manifest)),
            runtimeVersion: execFileSync(runtime, ['--version'], {
              encoding: 'utf8',
            }).trim(),
            source: execFileSync('git', ['rev-parse', 'HEAD'], {
              cwd: root,
              encoding: 'utf8',
            }).trim(),
            trackedDiffHash: hash(
              execFileSync('git', ['diff', 'HEAD'], { cwd: root }),
            ),
            lockHash: hash(readFileSync(join(root, 'pnpm-lock.yaml'))),
            fixtureHash: hash(readFileSync(fileURLToPath(import.meta.url))),
            helperHash: hash(readFileSync(script)),
            platform: process.platform,
            arch: process.arch,
          });
        }
        if (cleanupErrors.length)
          throw new Error([String(failure ?? ''), ...cleanupErrors].join('\n'));
        if (failure) throw failure;
      },
      120_000,
    );
  },
);
