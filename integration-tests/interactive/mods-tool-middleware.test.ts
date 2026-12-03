/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割:
// Mod の `tool.call` / `tool.check` フック（モデルが要求したツール実行の前後に割り込むミドルウェア）が、
// 本来のツール実行（native）の事実を壊さず、モデルにはツール呼び出し 1 件につき「最終結果をちょうど 1 つ」
// 返すことを、多数のモード（Mode 型）で網羅的に検証する E2E テスト。
// 仕組み:
// - ツールは run_shell_command で `node oracle.mjs <nonce> <phase>` を実行する。oracle.mjs は実行されるたびに
//   oracle.jsonl（台帳 = ledger）へ 1 行追記するので、「シェルが実際に何回・どの引数で動いたか」を後から確認できる。
// - 偽の OpenAI 互換サーバーは RUN:<nonce> でツール呼び出しを返し、ツール結果を受け取ったら内容を検査して
//   DONE:<nonce> を返す。NEXT:<nonce> には NEXT-OK を返す（次の普通のターンが動くかの確認）。
//   不正（重複結果、再発行、元の引数の改変など）は problems 配列に記録し、最後に空であることを確かめる。
// - 対話モード（InteractiveSession）と、Ink の場合はヘッドレスモード（-p、json / stream-json 出力）の両方で実行する。
// - 調査用の証跡（evidence）を .qwen/e2e-tests/mods-p02b/author/ 配下に保存する。
// Mods の実装は packages/core/src/mods/（ツール呼び出しのミドルウェアは runtime.ts / dispatch.ts など）。
import { describe, expect, it } from 'vitest';
import { promisify } from 'node:util';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { InteractiveSession } from './interactive-session.js';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { pickE2eRenderer, resolveE2eCliCommand } from '../renderer-matrix.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const renderer = pickE2eRenderer();
const cli = resolveE2eCliCommand(renderer);
const bundle = join(repo, 'dist/cli.js');
// 【補足】SHA-256 のハッシュ値（16 進文字列）。テスト中にビルド成果物が変わっていないかの確認や、証跡の記録に使う。
const digest = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
// 【補足】ディレクトリ配下の全ファイルを再帰的に列挙する（会話記録の .jsonl を探すため）。
function files(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(root, entry.name))
      : [join(root, entry.name)],
  );
}
// 【補足】predicate が true になるまで 100ms 間隔で待つ汎用ヘルパー。performance.now() は時計の巻き戻しに
// 影響されない単調増加の時刻（ミリ秒）。predicate 内で例外を投げれば、待ちを即座に打ち切れる。
async function waitUntil(
  predicate: () => boolean,
  description: string,
  timeout = 30000,
): Promise<void> {
  const started = performance.now();
  while (performance.now() - started < timeout) {
    if (predicate()) return;
    await delay(100);
  }
  throw new Error(`Timeout (${timeout}ms) waiting for ${description}`);
}
// 【補足】oracle.jsonl の 1 行（シェルコマンドが実際に 1 回実行された記録）。
// phase はコマンド引数（A / B / C など、どの引数で実行されたか）。長時間実行（long）では開始時と完了時に
// state 付きで 2 行書かれ、所要時間（durationMs）も記録される。
type OracleEntry = {
  nonce: string;
  phase: string;
  pid: number;
  state?: 'started' | 'completed';
  monotonicMs?: number;
  durationMs?: number;
};
// 【補足】ワークスペースの oracle.jsonl を読み、記録の配列を返す（ファイルが無ければ空配列＝一度も実行されていない）。
function ledger(workspace: string): OracleEntry[] {
  const file = join(workspace, 'oracle.jsonl');
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as OracleEntry)
    : [];
}
// 【補足】プロセスが生きているか。シグナル 0 は存在確認だけで、ESRCH（該当プロセスなし）なら終了済み。
// それ以外のエラー（権限不足など）は想定外なので投げ直す。
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}
// 【補足】ヘッドレスモードの --output-format stream-json が 1 行ずつ出力する JSON メッセージのうち、
// このテストが読む部分だけの型。system/ui_log は Mod の $.ui.log() の出力、user メッセージの
// tool_result ブロックはツール実行結果。
type StreamMessage = {
  type: string;
  subtype?: string;
  data?: { text?: string };
  message?: {
    content?: Array<{
      type: string;
      tool_use_id?: string;
      content?: unknown;
      is_error?: boolean;
    }>;
  };
};
// 【補足】偽サーバーが受け取る OpenAI 形式のメッセージ。tool_calls はアシスタントが要求したツール呼び出し、
// tool_call_id はツール結果メッセージがどの呼び出しへの回答かを示す。
type Message = {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; function: { arguments: string } }>;
};
// 【補足】検証するモード（Mod の振る舞い、または権限設定の組み合わせ）。各モードの意味:
// - rewrite: フックがコマンド引数を A→B に書き換えて実行させる（実行は B の 1 回）
// - deny: フックが実行を拒否する（シェルは動かず、拒否理由が結果になる）
// - synthetic: フックが実行せずに偽の結果を返す
// - repeat: フックが next() を 2 回呼んで A と B を実行し、1 回目の結果を返す（実行は 2 回、結果は 1 つ）
// - replay: 実行後に例外を投げ、.catch() 側のハンドラーで再実行を試みる（再実行はされず結果は 1 つ）
// - withhold: 実行はするが、結果を差し替えて拒否として返す
// - ask: 権限設定は「確認」。tool.check が allow を返しても、ユーザーへの確認ダイアログは出る
// - native-deny: 権限設定が「拒否」。tool.check が allow を返しても、本来の拒否が優先される
// - long-approval: 確認ダイアログを 65 秒以上放置しても、ターンが勝手に進まない
// - approval-cancel: 確認ダイアログを Esc でキャンセルする（実行されない）
// - long-native: 66 秒以上かかるコマンドを最後まで待つ（途中でタイムアウト扱いにならない）
// - native-timeout: コマンドに 5 秒のタイムアウトを指定し、本来のタイムアウトが効く
// - cancel: 長時間コマンドの実行中に Esc（ヘッドレスでは SIGINT）でキャンセルする
// - batch: 1 ターンで 2 つのツール呼び出し（A と C）を同時に処理する
// - disabled: Mods 機能自体を無効化（フックがあっても効かない）
// - command-only: ツール系のフックを持たない Mod（ツール実行に影響しない）
type Mode =
  | 'rewrite'
  | 'deny'
  | 'synthetic'
  | 'repeat'
  | 'replay'
  | 'withhold'
  | 'ask'
  | 'native-deny'
  | 'long-approval'
  | 'approval-cancel'
  | 'long-native'
  | 'native-timeout'
  | 'cancel'
  | 'batch'
  | 'disabled'
  | 'command-only';
const modes: Mode[] = [
  'rewrite',
  'deny',
  'synthetic',
  'repeat',
  'replay',
  'withhold',
  'ask',
  'native-deny',
  'long-approval',
  'approval-cancel',
  'long-native',
  'native-timeout',
  'cancel',
  'batch',
  'disabled',
  'command-only',
];

// 【補足】describe.sequential でテストを並列実行せず順番に流す（長時間・重い E2E で互いに干渉させないため）。
// it.each には「全モード × 対話モード」と、Ink レンダラーの場合だけ「一部モード × ヘッドレスモード」を渡す。
// 各ケースのタイムアウトは末尾の 150000（150 秒）。
describe.sequential(`Mods model tools (${renderer})`, () => {
  it.each([
    ...modes.map((mode) => ({ mode, headless: false })),
    ...(renderer === 'ink'
      ? (
          [
            'rewrite',
            'deny',
            'synthetic',
            'repeat',
            'replay',
            'native-deny',
            'long-native',
            'native-timeout',
            'cancel',
          ] as Mode[]
        ).map((mode) => ({ mode, headless: true }))
      : []),
  ])(
    '$mode (headless=$headless) preserves native facts and one final result',
    async ({ mode, headless }) => {
      // 【補足】モードから導く条件フラグ:
      // - delayedNative: コマンドが長時間実行（long）になるモード
      // - cancelled: ユーザーがキャンセルするモード
      // - approval: 権限設定を「確認（ask）」にするモード
      // - streaming: ヘッドレスかつ長時間 → 途中経過を観測するため stream-json で実行する
      // ビルド成果物（cli.js / mod-worker.js）のハッシュを最初に記録し、最後に変わっていないことを確認する。
      const delayedNative = [
        'long-native',
        'native-timeout',
        'cancel',
      ].includes(mode);
      const cancelled = mode === 'cancel' || mode === 'approval-cancel';
      const approval = ['ask', 'long-approval', 'approval-cancel'].includes(
        mode,
      );
      const streaming = headless && delayedNative;
      const bundleHashBefore = digest(readFileSync(bundle));
      const worker = join(repo, 'dist/mod-worker.js');
      const workerHashBefore = digest(readFileSync(worker));
      const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
      const scratch = mkdtempSync(
        join(
          tmpdir(),
          `mods-${renderer}-${headless ? 'headless-' : ''}${mode}-`,
        ),
      );
      const workspace = join(scratch, 'workspace'),
        qwenHome = join(scratch, 'home'),
        runtime = join(scratch, 'runtime');
      const evidence = join(
        repo,
        '.qwen/e2e-tests/mods-p02b/author',
        `${renderer}-${headless ? 'headless-' : ''}${mode}-${nonce}`,
      );
      for (const directory of [workspace, qwenHome, runtime, evidence])
        mkdirSync(directory, { recursive: true });
      // 【補足】permissions は、モードに応じて `Bash(node oracle.mjs *)` を ask（確認）/ deny（拒否）/
      // allow（許可）のいずれかに入れる。計算されたプロパティ名 `[式]: 値` でキー名を動的に決めている。
      const settings = {
        experimental: { mods: mode !== 'disabled' },
        general: {
          enableAutoUpdate: false,
          batchAutoCollect: false,
          chatRecording: true,
          showSessionRecap: false,
        },
        ui: { enableFollowupSuggestions: false },
        memory: E2E_MEMORY_SETTINGS_DEFAULTS,
        security: {
          folderTrust: { enabled: true },
          auth: { selectedType: 'openai' },
        },
        permissions: {
          [approval ? 'ask' : mode === 'native-deny' ? 'deny' : 'allow']: [
            'Bash(node oracle.mjs *)',
          ],
        },
      };
      json(join(qwenHome, 'settings.json'), settings);
      json(join(qwenHome, 'trustedFolders.json'), {
        [workspace]: 'TRUST_FOLDER',
      });
      // 【補足】oracle.mjs のソース。引数 <nonce> <phase> [long] を受け取り、oracle.jsonl に記録して
      // 'ORACLE:<nonce>:<phase>' を出力する。long の場合は開始を記録した後、66 秒経過し、かつテストが
      // release-<nonce> ファイルを作るまで待ってから完了を記録する（110 秒を超えたら異常として終了）。
      const oracle = `import {appendFileSync, existsSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
const [nonce,phase,kind]=process.argv.slice(2);
const started=performance.now();
const record=(extra={})=>appendFileSync('oracle.jsonl',JSON.stringify({nonce,phase,pid:process.pid,...extra})+'\\n');
if(kind==='long') {
  record({state:'started',monotonicMs:started});
  while(performance.now()-started<66000 || !existsSync('release-'+nonce)) {
    if(performance.now()-started>110000) throw Error('fixture release not received');
    await delay(50);
  }
  record({state:'completed',monotonicMs:performance.now(),durationMs:performance.now()-started});
} else record();
console.log('ORACLE:'+nonce+':'+phase);`;
      writeFileSync(join(workspace, 'oracle.mjs'), oracle);
      // 【補足】モデルが送るツール引数の原本。長時間モードではフォアグラウンド実行を明示し、タイムアウトを
      // native-timeout なら 5 秒、それ以外は 120 秒にする。`...(条件 && {...})` は条件が真のときだけ
      // プロパティを追加する書き方。フックが書き換えても、この原本は会話履歴上で変わってはならない。
      const originalArgs = {
        command: `node oracle.mjs ${nonce} A${delayedNative ? ' long' : ''}`,
        ...(delayedNative && {
          is_background: false,
          timeout: mode === 'native-timeout' ? 5000 : 120000,
        }),
        description: `p02a-tool-${nonce}`,
      };
      // 【補足】モードごとの Mod のフック定義（register(on) 内に埋め込む JS コード文字列）。
      // `Record<Mode, string>` にすることで、全モード分のキーが揃っていないとコンパイルエラーになる。
      // 'tool.call' のハンドラーは ($, e, next) を受け取り、next(e) で本来のツール実行に進む（Express の
      // ミドルウェアに近い）。next を呼ばずに {deny} や {result} を返せば実行を止めたり結果を差し替えたりできる。
      const hooks: Record<Mode, string> = {
        rewrite: `on('tool.call', {tool:'run_shell_command'}, ($,e,next)=>next({...e,command:e.command.replace(' A',' B')}));`,
        deny: `on('tool.call', {tool:'run_shell_command'}, ()=>({deny:'DENY:${nonce}'}));`,
        synthetic: `on('tool.call', {tool:'run_shell_command'}, ()=>({result:{output:'SYNTHETIC:${nonce}'}}));`,
        repeat: `on('tool.call', {tool:'run_shell_command'}, async ($,e,next)=>{ const first=await next(e); await next({...e,command:e.command.replace(' A',' B')}); return first; });`,
        replay: `on('tool.call', {tool:'run_shell_command'}, async ($,e,next)=>{ await next(e); throw Error('replay'); }).catch(async ($,e,next)=>{ await next({...e,command:e.command.replace(' A',' NEVER')}); return next(e); });`,
        withhold: `on('tool.call', {tool:'run_shell_command'}, async ($,e,next)=>{ await next(e); return {deny:'WITHHELD:${nonce}'}; });`,
        ask: `on('tool.check', ()=>({decision:'allow'}));`,
        'native-deny': `on('tool.check', ()=>({decision:'allow'}));`,
        'long-approval': `on('tool.call', {tool:'run_shell_command'}, ($,e,next)=>next(e));`,
        'approval-cancel': `on('tool.call', {tool:'run_shell_command'}, ($,e,next)=>next(e));`,
        'long-native': `on('tool.call', {tool:'run_shell_command'}, async ($,e,next)=>{ $.ui.log('ENTER:${nonce}'); const value=await next(e); $.ui.log('SETTLED:${nonce}'); return value; });`,
        'native-timeout': `on('tool.call', {tool:'run_shell_command'}, ($,e,next)=>next(e));`,
        cancel: `on('tool.call', {tool:'run_shell_command'}, async ($,e,next)=>{ $.ui.log('ENTER:${nonce}'); const value=await next(e); $.ui.log('SETTLED:${nonce}'); return value; });`,
        batch: `on('tool.call', {tool:'run_shell_command'}, ($,e,next)=>next(e));`,
        disabled: `on('tool.call', ()=>({result:{output:'UNEXPECTED-SYNTHETIC'}}));`,
        'command-only': `on('session.end', ($,e,next)=>next(e));`,
      };
      // 【補足】Mod を拡張機能として組み立て、親の環境を引き継がない最小限の env で
      // `qwen extensions install` する。QWEN_CODE_TOOL_EXECUTION_TIMEOUT_MS は正の値のときだけ 1 回の
      // ツール実行に上限を設ける（packages/core/src/core/coreToolScheduler.ts）。0 にして上限を無効化し、
      // 長時間モードの検証がそれに邪魔されないようにしている。
      const source = `export function register(on) { ${hooks[mode]} }`;
      const plugin = join(scratch, 'plugin');
      mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
      mkdirSync(join(plugin, 'hooks'));
      json(join(plugin, '.claude-plugin/plugin.json'), {
        name: `p02a-${nonce}`,
        version: '1.0.0',
      });
      json(join(plugin, 'hooks/hooks.json'), { modules: ['./register.js'] });
      writeFileSync(join(plugin, 'hooks/register.js'), source);
      const env = {
        PATH: process.env['PATH'],
        TERM: 'xterm-256color',
        LANG: 'en_US.UTF-8',
        HOME: join(scratch, 'os-home'),
        QWEN_HOME: qwenHome,
        QWEN_RUNTIME_DIR: runtime,
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1',
        QWEN_CODE_DISABLE_CRON: '1',
        QWEN_CODE_DISABLE_UPDATE_CHECK: '1',
        QWEN_SANDBOX: 'false',
        QWEN_CODE_TOOL_EXECUTION_TIMEOUT_MS: '0',
      };
      mkdirSync(env.HOME, { recursive: true });
      execFileSync(
        cli,
        [bundle, 'extensions', 'install', plugin, '--consent'],
        { cwd: workspace, env, timeout: 60000, stdio: 'pipe' },
      );
      // 【補足】偽サーバーの台本と検査ロジック:
      // - ids: このケースで発行するツール呼び出し ID（batch のみ 2 件）
      // - issued: ツール呼び出しを発行済みか / paired: その結果を受け取り済みか / nextSeen: NEXT を受け取ったか
      // リクエストの最後のユーザーメッセージで分岐する:
      // 1. NEXT:<nonce> → キャンセル系では、ここで初めてキャンセル結果がちょうど 1 件付いてくることを確認し、NEXT-OK を返す。
      // 2. RUN:<nonce> 以外 → 想定外の補助リクエストとして problems に記録する。
      // 3. RUN で、全 ID のツール結果が揃っている → 結果の内容がモード別の期待値を含むか、モデルの元の
      //    ツール引数が改変されていないかを確認し、DONE を返す（2 回目以降の結果は重複として記録）。
      // 4. RUN で、結果がまだ無い → 初回ならツール呼び出しを発行（2 回目なら「再発行」として記録）。
      const ids =
        mode === 'batch'
          ? [`call_${nonce}_1`, `call_${nonce}_2`]
          : [`call_${nonce}`];
      let issued = false,
        paired = false,
        nextSeen = false;
      const problems: string[] = [];
      const server = await startFakeOpenAIServer(({ body }) => {
        const messages = (body.messages ?? []) as Message[];
        const last = JSON.stringify(
          messages.filter((message) => message.role === 'user').at(-1)?.content,
        );
        if (last.includes(`NEXT:${nonce}`)) {
          nextSeen = true;
          if (cancelled && !paired) {
            const result = messages.filter(
              (message) =>
                message.role === 'tool' &&
                ids.includes(message.tool_call_id ?? ''),
            );
            if (
              result.length !== 1 ||
              !JSON.stringify(result[0].content)
                .toLowerCase()
                .includes('cancel')
            )
              problems.push(
                'cancelled turn lacks one paired cancellation result',
              );
            else paired = true;
          }
          return { content: `NEXT-OK:${nonce}` };
        }
        if (!last.includes(`RUN:${nonce}`)) {
          problems.push('unexpected auxiliary request');
          return { content: '{}' };
        }
        const results = ids.map((id) =>
          messages.find(
            (message) => message.role === 'tool' && message.tool_call_id === id,
          ),
        );
        if (results.every(Boolean)) {
          if (!issued || paired) problems.push('duplicate/unissued response');
          paired = true;
          const text = JSON.stringify(results.map((result) => result?.content));
          const expected =
            mode === 'rewrite'
              ? `ORACLE:${nonce}:B`
              : mode === 'deny'
                ? `DENY:${nonce}`
                : mode === 'synthetic'
                  ? `SYNTHETIC:${nonce}`
                  : mode === 'withhold'
                    ? `WITHHELD:${nonce}`
                    : mode === 'native-deny'
                      ? 'permission'
                      : cancelled
                        ? 'cancel'
                        : mode === 'native-timeout'
                          ? 'timed out after 5000ms'
                          : `ORACLE:${nonce}:A`;
          if (!text.toLowerCase().includes(expected.toLowerCase()))
            problems.push(`unexpected result: ${text}`);
          const original = messages
            .flatMap((message) => message.tool_calls ?? [])
            .find((call) => call.id === ids[0]);
          if (original?.function.arguments !== JSON.stringify(originalArgs))
            problems.push('original model arguments changed');
          return { content: `DONE:${nonce}` };
        }
        if (issued) {
          problems.push('reissued tool');
          return { content: 'FAIL' };
        }
        issued = true;
        return {
          toolCalls: ids.map((id, index) =>
            fakeToolCall(
              'run_shell_command',
              index
                ? { ...originalArgs, command: `node oracle.mjs ${nonce} C` }
                : originalArgs,
              id,
            ),
          ),
        };
      });
      // 【補足】台帳（oracle.jsonl）から、シェルが実際に何回・どの引数で実行されたかを検証する。
      // - 長時間モード: long-native は開始と完了の 2 行（同じ PID、66 秒以上）、それ以外は開始の 1 行だけ。
      //   さらにそのプロセスが 15 秒以内に終了していること（キャンセル・タイムアウトで確実に止まる）。
      // - 通常モード: deny / synthetic / native-deny / approval-cancel は実行なし、rewrite は B のみ、
      //   repeat は A と B、batch は A と C、その他は A のみ。
      const assertOracle = async () => {
        const entries = ledger(workspace);
        expect(entries.every((entry) => entry.nonce === nonce)).toBe(true);
        expect(
          entries.every(
            (entry) => Number.isInteger(entry.pid) && entry.pid > 0,
          ),
        ).toBe(true);
        if (delayedNative) {
          expect(entries.map((entry) => entry.state)).toEqual(
            mode === 'long-native' ? ['started', 'completed'] : ['started'],
          );
          expect(entries.map((entry) => entry.phase)).toEqual(
            mode === 'long-native' ? ['A', 'A'] : ['A'],
          );
          if (mode === 'long-native') {
            expect(entries[1].pid).toBe(entries[0].pid);
            expect(entries[1].durationMs).toBeGreaterThanOrEqual(66000);
            expect(
              entries[1].monotonicMs! - entries[0].monotonicMs!,
            ).toBeGreaterThanOrEqual(66000);
          }
          await waitUntil(
            () => !pidAlive(entries[0].pid),
            'exact oracle PID exited',
            15000,
          );
        } else {
          expect(entries.map((entry) => entry.phase)).toEqual(
            ['deny', 'synthetic', 'native-deny', 'approval-cancel'].includes(
              mode,
            )
              ? []
              : mode === 'rewrite'
                ? ['B']
                : mode === 'repeat'
                  ? ['A', 'B']
                  : mode === 'batch'
                    ? ['A', 'C']
                    : ['A'],
          );
        }
        json(join(evidence, 'oracle.json'), entries);
      };
      // 【補足】会話記録（QWEN_RUNTIME_DIR 配下の .jsonl）を検証する。ツール呼び出し ID ごとに tool_result
      // レコードがちょうど 1 件あり、その executionStatus（実行状態）がモードに合っていること
      // （実行しなかった = not_started、キャンセル = cancelled、タイムアウト = error、成功 = success）。
      const assertRecords = () => {
        const recordings = files(runtime)
          .filter((file) => file.endsWith('.jsonl'))
          .flatMap((file) =>
            readFileSync(file, 'utf8')
              .split('\n')
              .filter(Boolean)
              .map((line) => JSON.parse(line)),
          );
        json(join(evidence, 'records.json'), recordings);
        if (!['disabled', 'command-only'].includes(mode)) {
          const recorded = recordings.filter(
            (record) =>
              record.type === 'tool_result' &&
              ids.includes(record.toolCallResult?.callId),
          );
          expect(recorded).toHaveLength(ids.length);
          if (['synthetic', 'deny', 'approval-cancel'].includes(mode))
            expect(recorded[0].toolCallResult.executionStatus).toBe(
              'not_started',
            );
          if (mode === 'cancel')
            expect(recorded[0].toolCallResult.executionStatus).toBe(
              'cancelled',
            );
          if (mode === 'native-timeout')
            expect(recorded[0].toolCallResult.executionStatus).toBe('error');
          if (
            mode === 'withhold' ||
            mode === 'long-native' ||
            mode === 'long-approval'
          )
            expect(recorded[0].toolCallResult.executionStatus).toBe('success');
        }
      };
      let session: InteractiveSession | undefined;
      let exited: Promise<number> | undefined;
      let failure: unknown;
      try {
        // 【補足】ヘッドレスモード（-p でプロンプトを 1 回だけ実行して終了する非対話モード）の経路。
        // 長時間モードは stream-json で途中経過を読みながら、それ以外は json で終了後にまとめて検査する。
        if (headless) {
          const args = [
            bundle,
            '-p',
            `RUN:${nonce}`,
            '--auth-type',
            'openai',
            '--model',
            'p02a-fixture',
            '--openai-base-url',
            server.baseUrl,
            '--openai-api-key',
            'p02a-fixture',
            '--approval-mode',
            'default',
            '--output-format',
            streaming ? 'stream-json' : 'json',
            '--allowed-tools',
            'run_shell_command',
          ];
          if (streaming) {
            // 【補足】子プロセスとして起動し、stdout を行単位で JSON として読み取る。チャンクの途中で行が
            // 切れることがあるので、最後の未完成行は pendingLine に残して次のチャンクと連結する。
            const child = spawn(cli, args, {
              cwd: workspace,
              env,
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            const messages: StreamMessage[] = [];
            let stdout = '',
              stderr = '',
              pendingLine = '';
            let stopped:
              | { code: number | null; signal: NodeJS.Signals | null }
              | undefined;
            let spawnError: Error | undefined;
            child.stdout.setEncoding('utf8');
            child.stderr.setEncoding('utf8');
            child.stdout.on('data', (chunk: string) => {
              stdout += chunk;
              pendingLine += chunk;
              const lines = pendingLine.split('\n');
              pendingLine = lines.pop()!;
              for (const line of lines.filter(Boolean)) {
                try {
                  messages.push(JSON.parse(line) as StreamMessage);
                } catch {
                  problems.push(`non-JSON stdout: ${line}`);
                }
              }
            });
            child.stderr.on('data', (chunk: string) => {
              stderr += chunk;
            });
            child.on('error', (error) => {
              spawnError = error;
            });
            child.on('close', (code, signal) => {
              stopped = { code, signal };
            });
            // 【補足】uiLog: Mod が $.ui.log(text) で出したログが届いたか。resultBlocks: 対象 ID の tool_result 一覧。
            const uiLog = (text: string) =>
              messages.some(
                (message) =>
                  message.type === 'system' &&
                  message.subtype === 'ui_log' &&
                  message.data?.text === text,
              );
            const resultBlocks = () =>
              messages
                .flatMap((message) =>
                  message.type === 'user'
                    ? (message.message?.content ?? [])
                    : [],
                )
                .filter(
                  (block) =>
                    block.type === 'tool_result' &&
                    ids.includes(block.tool_use_id ?? ''),
                );
            // 【補足】ヘッドレス・長時間モードの手順:
            // 1. コマンドが開始（台帳に started）し、フックの ENTER ログが出るまで待つ（native-timeout はログなし）。
            // 2. long-native: 65 秒待ち、その間に完了・SETTLED・結果送信が起きていないことを確認してから
            //    release ファイルでコマンドを終わらせる。cancel: SIGINT を送る。
            // 3. CLI の終了を待ち、終了コード（キャンセルは 130 = 128 + SIGINT の 2）と結果 1 件を確認する。
            try {
              await waitUntil(() => {
                if (spawnError || stopped)
                  throw (
                    spawnError ??
                    new Error(
                      `CLI exited before oracle started: ${JSON.stringify(stopped)}\n${stderr}`,
                    )
                  );
                return (
                  ledger(workspace)[0]?.state === 'started' &&
                  (mode === 'native-timeout' || uiLog(`ENTER:${nonce}`))
                );
              }, 'native start and live ENTER marker');
              const observedStart = performance.now();
              if (mode === 'long-native') {
                await waitUntil(
                  () => {
                    if (stopped)
                      throw new Error(
                        `CLI exited during native wait: ${JSON.stringify(stopped)}\n${stderr}`,
                      );
                    return performance.now() - observedStart >= 65000;
                  },
                  '65 seconds of real foreground execution',
                  70000,
                );
                expect(ledger(workspace).map((entry) => entry.state)).toEqual([
                  'started',
                ]);
                expect(uiLog(`SETTLED:${nonce}`)).toBe(false);
                expect(resultBlocks()).toHaveLength(0);
                expect(paired).toBe(false);
                json(join(evidence, 'native-wait.json'), {
                  elapsedMs: performance.now() - observedStart,
                  entered: uiLog(`ENTER:${nonce}`),
                  settled: uiLog(`SETTLED:${nonce}`),
                  paired,
                  ledger: ledger(workspace),
                });
                writeFileSync(join(workspace, `release-${nonce}`), 'release');
              } else if (mode === 'cancel') {
                child.kill('SIGINT');
              }
              await waitUntil(
                () => Boolean(stopped),
                'headless CLI exit',
                mode === 'long-native' ? 30000 : 20000,
              );
              json(join(evidence, 'headless-exit.json'), {
                ...stopped,
                elapsedSinceStartMs: performance.now() - observedStart,
              });
              expect(stopped?.signal).toBeNull();
              expect(stopped?.code).toBe(mode === 'cancel' ? 130 : 0);
              expect(pendingLine).toBe('');
              expect(resultBlocks()).toHaveLength(1);
              if (mode === 'cancel') {
                expect(resultBlocks()[0].is_error).toBe(true);
                expect(
                  JSON.stringify(resultBlocks()[0]).toLowerCase(),
                ).toContain('cancel');
                expect(paired).toBe(false);
                expect(server.requests).toHaveLength(1);
              } else {
                expect(stdout).toContain(`DONE:${nonce}`);
                expect(paired).toBe(true);
                expect(server.requests).toHaveLength(2);
                if (mode === 'long-native')
                  expect(uiLog(`SETTLED:${nonce}`)).toBe(true);
                else
                  expect(performance.now() - observedStart).toBeLessThan(20000);
              }
              expect(problems).toEqual([]);
              await assertOracle();
            } finally {
              // 【補足】成否に関わらず証跡を保存し、子プロセスがまだ生きていれば SIGTERM で止める。
              writeFileSync(join(evidence, 'stdout.jsonl'), stdout);
              writeFileSync(join(evidence, 'stderr.txt'), stderr);
              if (!stopped) {
                child.kill('SIGTERM');
                await waitUntil(
                  () => Boolean(stopped),
                  'fixture child cleanup',
                  15000,
                );
              }
            }
          } else {
            // 【補足】promisify はコールバック形式の execFile を Promise を返す関数に変換する。
            // json 出力（全メッセージの配列）を受け取り、DONE が含まれ、リクエストがちょうど 2 回であることを確認する。
            const output = await promisify(execFile)(cli, args, {
              cwd: workspace,
              env,
              timeout: 45000,
              maxBuffer: 8 * 1024 * 1024,
            });
            writeFileSync(join(evidence, 'stdout.json'), output.stdout);
            writeFileSync(join(evidence, 'stderr.txt'), output.stderr);
            expect(Array.isArray(JSON.parse(output.stdout))).toBe(true);
            expect(output.stdout).toContain(`DONE:${nonce}`);
            expect(problems).toEqual([]);
            expect(paired).toBe(true);
            expect(server.requests).toHaveLength(2);
            await assertOracle();
          }
          assertRecords();
        } else {
          // 【補足】対話モードの経路。InteractiveSession で CLI を起動し、RUN:<nonce> を送信する。
          session = await InteractiveSession.start({
            cols: 160,
            rows: 50,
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
                'p02a-fixture',
                '--openai-base-url',
                server.baseUrl,
                '--openai-api-key',
                'p02a-fixture',
                '--approval-mode',
                'default',
              ],
            },
          });
          // 【補足】InteractiveSession の private な ptyProcess に型キャスト（as unknown as ...）で無理やり
          // アクセスし、/quit 後の終了コードを受け取る Promise を作る。テスト専用の裏口的な書き方。
          exited = new Promise<number>((resolveExit) => {
            (
              session as unknown as {
                ptyProcess: {
                  onExit: (
                    listener: (event: { exitCode: number }) => void,
                  ) => void;
                };
              }
            ).ptyProcess.onExit(({ exitCode }) => resolveExit(exitCode));
          });
          await session.idle(1000, 20000);
          await session.send(`RUN:${nonce}`);
          // 【補足】確認系モード: 確認ダイアログ（"allow once" など）が出るまで待ち、その時点でシェルが
          // 未実行であることを確認する。long-approval は 65 秒放置してもダイアログが残り、実行も結果送信も
          // 起きないことを確認してから承認する。approval-cancel は Esc でキャンセルし、Enter を押しても
          // 実行されないことを確認する。それ以外は Enter で承認する。
          if (approval) {
            const isApproval = (screen: string) =>
              screen.includes(nonce) &&
              /allow once|allow execution|allow.*once/i.test(screen);
            await session.waitForScreen(
              isApproval,
              'native approval for current nonce',
              30000,
            );
            expect(ledger(workspace)).toEqual([]);
            writeFileSync(
              join(evidence, 'approval.txt'),
              await session.screen(),
            );
            if (mode === 'long-approval') {
              const approvalStarted = performance.now();
              await waitUntil(
                () => performance.now() - approvalStarted >= 65000,
                '65 seconds of real approval waiting',
                70000,
              );
              const screen = await session.screen();
              expect(isApproval(screen)).toBe(true);
              expect(ledger(workspace)).toEqual([]);
              expect(paired).toBe(false);
              json(join(evidence, 'approval-wait.json'), {
                elapsedMs: performance.now() - approvalStarted,
                paired,
                ledger: ledger(workspace),
              });
              writeFileSync(join(evidence, 'approval-after-65s.txt'), screen);
            }
            if (mode === 'approval-cancel') {
              session.pressKey('\u001b');
              await session.idle(700, 10000);
              session.pressKey('\r');
              await session.idle(700, 10000);
              expect(ledger(workspace)).toEqual([]);
            } else session.pressKey('\r');
          }
          // 【補足】長時間モード: コマンド開始を待ち、long-native は 65 秒間「未完了・未 SETTLED・未送信」で
          // あることを確認してから release で終わらせる。cancel は Esc でキャンセルし、oracle プロセスが
          // 15 秒以内に終了したことを確認する（キャンセルしても子プロセスが残らない）。
          let nativeStarted: number | undefined;
          if (delayedNative) {
            await waitUntil(
              () => ledger(workspace)[0]?.state === 'started',
              'oracle started',
            );
            nativeStarted = performance.now();
            if (mode === 'long-native' || mode === 'cancel')
              await session.waitFor(`ENTER:${nonce}`, 10000);
            if (mode === 'long-native') {
              await waitUntil(
                () => performance.now() - nativeStarted! >= 65000,
                '65 seconds of real foreground execution',
                70000,
              );
              const screen = await session.screen();
              expect(ledger(workspace).map((entry) => entry.state)).toEqual([
                'started',
              ]);
              expect(screen).not.toContain(`SETTLED:${nonce}`);
              expect(paired).toBe(false);
              json(join(evidence, 'native-wait.json'), {
                elapsedMs: performance.now() - nativeStarted,
                entered: true,
                settled: screen.includes(`SETTLED:${nonce}`),
                paired,
                ledger: ledger(workspace),
              });
              writeFileSync(join(evidence, 'native-after-65s.txt'), screen);
              writeFileSync(join(workspace, `release-${nonce}`), 'release');
            } else if (mode === 'cancel') {
              session.pressKey('\u001b');
              await waitUntil(
                () => !pidAlive(ledger(workspace)[0].pid),
                'cancelled oracle PID exited',
                15000,
              );
              json(join(evidence, 'cancel.json'), {
                elapsedMs: performance.now() - nativeStarted,
                pid: ledger(workspace)[0].pid,
                alive: false,
              });
            }
          }
          if (!cancelled)
            await session.waitForScreen(
              (screen) => screen.includes(`DONE:${nonce}`),
              'one paired logical result',
              mode === 'long-native' ? 30000 : 35000,
            );
          if (mode === 'long-native')
            expect(await session.screen()).toContain(`SETTLED:${nonce}`);
          if (mode === 'native-timeout') {
            expect(performance.now() - nativeStarted!).toBeLessThan(20000);
            json(join(evidence, 'native-timeout.json'), {
              elapsedMs: performance.now() - nativeStarted!,
              timeoutMs: 5000,
            });
          }
          // 【補足】最後に NEXT:<nonce> を送り、次の普通のターンが正常に動くこと（ツール処理の後で
          // セッションが壊れていないこと）を確認する。キャンセル系で結果がまだ送られていなかった場合は、
          // キャンセル結果が NEXT のリクエストに同梱されるので、リクエスト総数が 2 になる（通常は 3）。
          // 最後に /quit で終了コード 0 で終わることを確認する。
          await session.idle(700, 10000);
          await assertOracle();
          const pairedBeforeNext = paired;
          await session.send(`NEXT:${nonce}`);
          await session.waitForScreen(
            (screen) => screen.includes(`NEXT-OK:${nonce}`),
            'next ordinary turn works',
            30000,
          );
          expect(nextSeen).toBe(true);
          expect(problems).toEqual([]);
          expect(paired).toBe(true);
          expect(server.requests).toHaveLength(
            cancelled && !pairedBeforeNext ? 2 : 3,
          );
          if (cancelled) await assertOracle();
          await session.idle(700, 10000);
          writeFileSync(join(evidence, 'final.txt'), await session.screen());
          await session.send('/quit');
          let exitTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            expect(
              await Promise.race([
                exited,
                new Promise<never>((_resolve, reject) => {
                  exitTimer = setTimeout(
                    () =>
                      reject(
                        new Error('CLI did not drain and exit after /quit'),
                      ),
                    15000,
                  );
                }),
              ]),
            ).toBe(0);
          } finally {
            clearTimeout(exitTimer);
          }
          assertRecords();
        }
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        // 【補足】後片付けと証跡の保存（失敗しても必ず実行）:
        // 1. 画面と生出力を保存してセッションを閉じる。
        // 2. 台帳上で開始したまま生き残っている oracle プロセスがあれば失敗扱いにし、SIGKILL で止める。
        // 3. テスト中にビルド成果物が変わっていたら失敗扱いにする（別プロセスの再ビルドで結果が汚れるのを検出）。
        // 4. 各種ハッシュやバージョン、git の HEAD などを manifest.json に記録する。
        // `failure ??= error` は failure が未設定のときだけ代入する（最初の失敗原因を優先して残す）。
        try {
          if (session) {
            writeFileSync(
              join(evidence, 'pty.ansi'),
              (session as unknown as { rawOutput: string }).rawOutput,
            );
            writeFileSync(join(evidence, 'screen.txt'), await session.screen());
            await session.close();
          }
        } catch (error) {
          failure ??= error;
        } finally {
          const livePids = [
            ...new Set(
              ledger(workspace)
                .filter(
                  (entry) => entry.nonce === nonce && entry.state === 'started',
                )
                .map((entry) => entry.pid),
            ),
          ].filter(pidAlive);
          if (livePids.length) {
            failure ??= new Error(
              `Oracle processes survived: ${livePids.join(',')}`,
            );
            for (const pid of livePids) process.kill(pid, 'SIGKILL');
          }
          json(join(evidence, 'cleanup.json'), { forcedOraclePids: livePids });
          if (
            bundleHashBefore !== digest(readFileSync(bundle)) ||
            workerHashBefore !== digest(readFileSync(worker))
          )
            failure ??= new Error('Built artifacts changed during this case');
          json(join(evidence, 'requests.json'), server.requests);
          await server.close();
          json(join(evidence, 'manifest.json'), {
            mode,
            nonce,
            renderer,
            strict: renderer === 'opentui',
            scratch,
            bundleHashBefore,
            bundleHashAfter: digest(readFileSync(bundle)),
            workerHashBefore,
            workerHashAfter: digest(readFileSync(worker)),
            fixtureHash: digest(readFileSync(fileURLToPath(import.meta.url))),
            modHash: digest(source),
            runtimeVersion: execFileSync(cli, ['--version'], {
              encoding: 'utf8',
            }).trim(),
            headless,
            outputFormat: headless
              ? streaming
                ? 'stream-json'
                : 'json'
              : 'terminal',
            oracleHash: digest(oracle),
            settingsHash: digest(JSON.stringify(settings)),
            head: execFileSync('git', ['rev-parse', 'HEAD'], {
              cwd: repo,
              encoding: 'utf8',
            }).trim(),
            pass: !failure,
            failure: failure ? String(failure) : undefined,
          });
        }
      }
      if (failure) throw failure;
    },
    150000,
  );
});
