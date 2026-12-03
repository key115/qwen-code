/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { startFakeOpenAIServer } from '../fake-openai-server.js';
import { pickE2eRenderer, resolveE2eCliCommand } from '../renderer-matrix.js';
import { InteractiveSession } from './interactive-session.js';

// 【補足】このファイルの役割: TUI のレンダラー移行（ink → OpenTUI）に向けた受け入れテスト。
// 同じシナリオを ink / opentui の両レンダラーで実行し（renderer-matrix.ts が環境変数から選ぶ）、
// 移行後も次の基本操作が壊れていないことを確かめる:
//   1. 複数ターンの会話: 各ターンの入力が欠けずにモデルへ送られ、前ターンの回答が履歴に残る
//   2. /hooks ダイアログ: Enter で階層を下り、Esc で 1 段ずつ戻り、最後に入力欄へ戻れる
//   3. 端末サイズ変更（80x12、40x10 → 100x30 に復帰）しても長いフック詳細を最後まで閲覧できる
// opentui の場合はスクロール操作（End/Home/↑）まで厳密に検証し（strict）、ink では
// 短い端末での表示切れを既知の挙動として記録するに留める（result.json の inkException）。

// 【補足】prompts / answers は各ターンの入力と、フェイクモデルが返す回答。日本語・中国語・絵文字を
// 混ぜてマルチバイト文字が途中で欠けたり重複したりしないことも確認する。

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const renderer = pickE2eRenderer();
const runtime = resolveE2eCliCommand(renderer);
const bundle = join(root, 'dist/cli.js');
const digest = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
const writeJson = (path: string, value: unknown) =>
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const prompts = ['migration first 中文🙂', 'migration second turn'];
const answers = ['FIRST_REPLY_甲乙🙂_DONE', 'SECOND_REPLY_丙丁🙂_DONE'];

// 【補足】ディレクトリを再帰的にたどり、[相対パス, SHA-256] の一覧を名前順で返す。
// dist/ 配下のビルド成果物の指紋（bundle-manifest.json）として証跡に残し、どのビルドで
// テストしたかを後から特定できるようにする。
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
        : [[name, digest(readFileSync(path))]];
    });
}

// 【補足】画面が predicate を満たすまで 100ms 間隔で最大 20 秒待ち、満たした時点の画面を返す。
// 待っている間に CLI が終了してしまった場合は、タイムアウトを待たずに即座に失敗させる
// （原因調査のため終了情報と画面をエラーメッセージに含める）。
async function visible(
  session: InteractiveSession,
  predicate: (screen: string) => boolean,
  description: string,
): Promise<string> {
  const deadline = Date.now() + 20_000;
  do {
    const screen = await session.viewport();
    if (predicate(screen)) return screen;
    const exit = session.exitResult();
    if (exit) {
      throw new Error(
        `${description}: CLI exited (${JSON.stringify(exit)})\n${screen}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error(
    `${description}\nVisible screen:\n${await session.viewport()}`,
  );
}

// 【補足】describe.sequential は中のテストを並行させず順番に実行する指定（擬似端末を使う重いテストのため）。
describe.sequential(`TUI migration (${runtime}+${renderer})`, () => {
  it('preserves multi-turn submission and Hooks navigation across resize', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'qwen-tui-migration-'));
    const workspace = join(scratch, 'workspace');
    const home = join(scratch, 'qwen-home');
    const runtimeDir = join(scratch, 'runtime');
    const system = join(scratch, 'system.json');
    const defaults = join(scratch, 'defaults.json');
    const evidenceRoot =
      process.env['QWEN_TUI_ACCEPTANCE_OUT'] ??
      join(root, '.qwen/e2e-tests/tui-migration');
    for (const path of [workspace, home, runtimeDir, evidenceRoot]) {
      mkdirSync(path, { recursive: true });
    }
    const evidence = mkdtempSync(join(evidenceRoot, `${runtime}-${renderer}-`));
    const frames: Record<string, string> = {};
    let session: InteractiveSession | undefined;
    let failure: string | undefined;
    // 【補足】フェイクモデルは n 回目のリクエストに answers[n] を 2 チャンク（先頭 6 文字と残り）に分けて
    // ストリーミングで返す。分割点がマルチバイト文字の途中になり得る組み合わせで、ストリーム結合の
    // 正しさも検証する。想定より多いリクエストが来たら目立つ文字列を返す。
    const server = await startFakeOpenAIServer(({ requestIndex }) => ({
      contentChunks:
        requestIndex < answers.length
          ? [answers[requestIndex].slice(0, 6), answers[requestIndex].slice(6)]
          : ['UNEXPECTED_EXTRA_REQUEST'],
    }));
    try {
      writeJson(system, { $version: 4 });
      writeJson(defaults, { $version: 4 });
      writeJson(join(home, 'settings.json'), {
        security: {
          auth: { selectedType: 'openai' },
          folderTrust: { enabled: false },
        },
        general: { enableAutoUpdate: false, showSessionRecap: false },
        ui: { enableFollowupSuggestions: false },
        memory: E2E_MEMORY_SETTINGS_DEFAULTS,
        // 【補足】/hooks ダイアログの表示確認用に、非常に長いコマンド文字列を持つ PreToolUse フックを
        // 定義する。'/usr/bin/true # ...' なので実行されても何もしない。末尾の HOOK_END が画面に
        // 出せれば、長いコマンドの最後まで表示・スクロールできた証拠になる。
        hooks: {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [
                {
                  type: 'command',
                  command:
                    '/usr/bin/true # ' +
                    'HOOK_LONG_DETAIL_'.repeat(24) +
                    ' HOOK_END',
                },
              ],
            },
          ],
        },
      });
      session = await InteractiveSession.start({
        cols: 100,
        rows: 30,
        cwd: workspace,
        inheritEnv: false,
        env: {
          PATH: process.env['PATH'],
          HOME: scratch,
          QWEN_HOME: home,
          QWEN_RUNTIME_DIR: runtimeDir,
          QWEN_CODE_SYSTEM_SETTINGS_PATH: system,
          QWEN_CODE_SYSTEM_DEFAULTS_PATH: defaults,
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
        args: [
          '--auth-type',
          'openai',
          '--openai-api-key',
          'fake-key',
          '--openai-base-url',
          server.baseUrl,
          '--model',
          'fake-model',
          '--approval-mode',
          'default',
        ],
      });
      await visible(
        session,
        (screen) =>
          screen.includes('Type your message') &&
          !screen.includes('Initializing...'),
        'ready prompt must be visible after initialization',
      );
      // 【補足】複数ターン会話の検証。各ターンで:
      //   1. 回答が画面にちょうど 1 回だけ表示される（split の結果が 2 要素 = 出現 1 回）
      //   2. モデルへのリクエスト数がターン数と一致する
      //   3. リクエスト内の user メッセージが過去ターン分も含めて全て揃い、内容が入力どおり
      //      （CLI が自動付与する <system-reminder> パートは比較から除外する）
      //   4. 2 ターン目以降は前ターンの回答が assistant メッセージとして履歴に含まれる
      // content は文字列またはパーツ配列のどちらもあり得るので、配列形式に正規化してから比べる。
      for (let index = 0; index < prompts.length; index++) {
        await session.idle(300);
        await session.send(prompts[index]);
        frames[`turn-${index}`] = await visible(
          session,
          (screen) => screen.includes(answers[index]),
          `response ${index} must reach the viewport`,
        );
        expect(frames[`turn-${index}`].split(answers[index])).toHaveLength(2);
        await session.idle(300);
        expect(server.requests).toHaveLength(index + 1);
        const messages = server.requests[index].body['messages'] as Array<{
          role: string;
          content: unknown;
        }>;
        const users = messages.filter((message) => message.role === 'user');
        expect(users).toHaveLength(index + 1);
        for (let turn = 0; turn <= index; turn++) {
          const content = users[turn].content;
          const parts =
            typeof content === 'string'
              ? [{ type: 'text', text: content }]
              : (content as Array<{ type: string; text?: string }>);
          expect(
            parts.filter((part) => !part.text?.startsWith('<system-reminder>')),
          ).toEqual([{ type: 'text', text: prompts[turn] }]);
        }
        if (index > 0) {
          expect(
            JSON.stringify(messages.filter((m) => m.role === 'assistant')),
          ).toContain(answers[index - 1]);
        }
      }

      await session.idle(300);
      // 【補足】/hooks ダイアログを開き、Enter で イベント → Matchers → Matcher: → Command:（詳細）と
      // 階層を下っていく。opentui では End キー（\x1b[F）で詳細の末尾へ移動して HOOK_END を表示させる。
      await session.send('/hooks');
      await visible(
        session,
        (screen) => screen.includes('Hooks'),
        'Hooks opens',
      );
      for (const label of ['Matchers', 'Matcher:', 'Command:']) {
        await session.idle(300);
        session.pressKey('\r');
        await visible(
          session,
          (screen) => screen.includes(label),
          `Hooks navigation reaches ${label}`,
        );
      }
      if (renderer === 'opentui') {
        await session.idle(300);
        session.pressKey('\x1b[F');
      }
      frames['detail-wide'] = await visible(
        session,
        (screen) => screen.includes('HOOK_END'),
        'wide detail shows the complete command',
      );
      // 【補足】端末を小さくしながら詳細表示を確認する。画面の行数が端末の行数と一致すること
      // （はみ出して崩れていないこと）を確認し、opentui ではさらに:
      //   1. End で末尾の操作説明（help.）まで移動できる
      //   2. ↑（\x1b[A）を最大 40 回押して、長いコマンドの末尾 HOOK_END まで戻れる
      //   3. Home（\x1b[H）で詳細の先頭（Event:）へ戻れる
      for (const [cols, rows] of [
        [80, 12],
        [40, 10],
      ]) {
        session.resize(cols, rows);
        await session.idle(300);
        frames[`detail-${cols}x${rows}-head`] = await session.viewport();
        expect(frames[`detail-${cols}x${rows}-head`].split('\n')).toHaveLength(
          rows,
        );
        if (renderer === 'opentui') {
          session.pressKey('\x1b[F');
          frames[`detail-${cols}x${rows}-end`] = await visible(
            session,
            (screen) => screen.includes('help.'),
            `End reaches the final instructions at ${cols}x${rows}`,
          );
          for (
            let step = 0;
            step < 40 && !(await session.viewport()).includes('HOOK_END');
            step++
          ) {
            session.pressKey('\x1b[A');
            await session.idle(100);
          }
          frames[`detail-${cols}x${rows}-command-tail`] = await visible(
            session,
            (screen) => screen.includes('HOOK_END'),
            `the command tail is reachable at ${cols}x${rows}`,
          );
          await session.idle(300);
          session.pressKey('\x1b[H');
          await visible(
            session,
            (screen) => screen.includes('Event:'),
            `Home returns to the detail head at ${cols}x${rows}`,
          );
        }
      }
      session.resize(100, 30);
      await session.idle(300);
      if (renderer === 'opentui') session.pressKey('\x1b[F');
      frames['detail-restored'] = await visible(
        session,
        (screen) => screen.includes('HOOK_END'),
        'restored terminal retains the full detail',
      );
      expect(frames['detail-restored'].split('\n')).toHaveLength(30);
      // 【補足】元のサイズに戻した後、Esc を押すたびにダイアログ内で 1 階層ずつ戻ること
      // （ダイアログ自体は閉じないこと）、最後の Esc で入力欄へ戻ることを確認する。
      // 最後に、ダイアログ操作でモデルへの余計なリクエストが発生していない（2 件のまま）ことを確認する。
      for (const [step, label] of [
        ['handlers', 'Matcher:'],
        ['matchers', 'Matchers'],
        ['events', 'PostToolUse'],
      ]) {
        session.pressKey('\x1b');
        await session.idle(300);
        frames[`back-${step}`] = await visible(
          session,
          (screen) => screen.includes(label) && !screen.includes('Command:'),
          `Escape returns to ${step}, keeping the dialog open`,
        );
      }
      session.pressKey('\x1b');
      await session.idle(300);
      frames['prompt-restored'] = await visible(
        session,
        (screen) =>
          screen.includes('Type your message') && !screen.includes('Command:'),
        'Escape returns to the prompt',
      );
      expect(server.requests).toHaveLength(2);
    } catch (error) {
      failure =
        error instanceof Error ? (error.stack ?? error.message) : String(error);
    } finally {
      // 【補足】後始末（画面記録 → セッション終了 → サーバー停止 → 一時ディレクトリ削除）を行い、
      // 失敗は failure に追記する。最後に証跡（端末出力・画面・リクエスト・ビルドやソースのハッシュ・
      // 実行環境情報）を書き出す。テスト失敗は全ての証跡を保存した後で throw する。
      try {
        if (session) {
          frames['final'] = await session.viewport();
        }
        try {
          await session?.close();
        } finally {
          await server.close();
          rmSync(scratch, { recursive: true, force: true });
        }
      } catch (error) {
        const cleanupFailure =
          error instanceof Error ? error.message : String(error);
        failure = [failure, cleanupFailure].filter(Boolean).join('\n');
      } finally {
        if (session) {
          writeFileSync(join(evidence, 'terminal.ansi'), session.output());
        }
        const manifest = artifactFiles(join(root, 'dist'));
        writeJson(join(evidence, 'bundle-manifest.json'), manifest);
        writeJson(join(evidence, 'frames.json'), frames);
        writeJson(join(evidence, 'requests.json'), server.requests);
        writeJson(join(evidence, 'result.json'), {
          result: failure ? 'FAIL' : 'PASS',
          failure,
          source: execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: root,
            encoding: 'utf8',
          }).trim(),
          workingDiffSha256: digest(
            execFileSync('git', ['diff', 'HEAD'], { cwd: root }),
          ),
          bundleSha256: digest(readFileSync(bundle)),
          bundleManifestSha256: digest(JSON.stringify(manifest)),
          fixtureSha256: digest(readFileSync(fileURLToPath(import.meta.url))),
          lockSha256: digest(readFileSync(join(root, 'pnpm-lock.yaml'))),
          runtime,
          runtimeVersion: execFileSync(runtime, ['--version'], {
            encoding: 'utf8',
          }).trim(),
          renderer,
          strict: renderer === 'opentui',
          exit: session?.exitResult(),
          terminalUnicodeVersion: '11',
          platform: process.platform,
          arch: process.arch,
          inkException:
            renderer === 'ink'
              ? 'Existing short-terminal Hooks clipping is recorded, not asserted as desired behavior.'
              : undefined,
        });
        console.log(`TUI migration evidence: ${evidence}`);
      }
    }
    if (failure) throw new Error(failure);
  });
});
