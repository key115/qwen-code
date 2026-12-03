/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: kernel-manager.ts の NodeReplKernelManager（JavaScript カーネルを子プロセスで
// 起動・管理し、セルの実行・キャンセル・リセット・破棄を行うホスト側クラス）の結合テスト。
// mcp-server.ts の `js` / `js_reset` ツールはこのクラスの exec() / reset() を呼ぶだけなので、
// REPL の振る舞いの大半はここで検証される。テストごとに一時ディレクトリ（workDir）を cwd にした
// 新しいマネージャーを作り（beforeEach）、終了後に dispose してディレクトリを消す（afterEach）。
// 主な検証対象:
// - セル間の変数（バインディング）の引き継ぎ・クロージャの共有・スコープ規則
// - エラー時の部分コミット、キャンセル/タイムアウト時のセル開始時点への巻き戻し
// - タイムアウトやハングしたカーネルの強制終了と置き換え、子孫プロセスの後片付け
// - Computer Use（cua）セッションの非同期破棄、モジュールルートの追加、出力・画像の扱い
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NodeReplKernelManager,
  type KernelManagerOptions,
  type NodeReplExecOutcome,
  type NodeReplTextEvent,
} from './kernel-manager.js';
import { NodeReplSecurityPolicy } from './security-policy.js';

// 【補足】EXEC_TIMEOUT は 1 セルの実行タイムアウト、TEST_TIMEOUT は 1 テスト全体のタイムアウト（ミリ秒）。
// 実際に子プロセスを起動するため、vitest の既定（5 秒）より長くしている。
const EXEC_TIMEOUT = 15_000;
const TEST_TIMEOUT = 60_000;
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let workDir: string;
let manager: NodeReplKernelManager;

// 【補足】実行結果からテキストイベントだけを取り出す。`(event): event is NodeReplTextEvent => ...` は
// 型ガード（type guard）で、filter の結果の型を NodeReplTextEvent[] に絞り込める
// （Java ならキャストが必要なところを、コンパイラが自動で型を狭める）。
function textEvents(outcome: NodeReplExecOutcome): NodeReplTextEvent[] {
  return outcome.events.filter(
    (event): event is NodeReplTextEvent => event.type === 'text',
  );
}

function texts(outcome: NodeReplExecOutcome): string[] {
  return textEvents(outcome).map((event) => event.text);
}

// 【補足】workDir を cwd・一時ルート・読み取り可能ルートにしたマネージャーを作る。
// overrides で policy / readableRoots / preloadCua だけ差し替えられる（Pick で選べる項目を限定している）。
function makeManager(
  overrides: Partial<
    Pick<KernelManagerOptions, 'policy' | 'readableRoots' | 'preloadCua'>
  > = {},
): NodeReplKernelManager {
  return new NodeReplKernelManager({
    cwd: workDir,
    homeDir: os.homedir(),
    tmpRootDir: path.join(workDir, 'repl-tmp'),
    policy: NodeReplSecurityPolicy.default(),
    readableRoots: [workDir],
    ...overrides,
  });
}

// 【補足】root（node_modules ディレクトリ）の下に ESM パッケージ（package.json と index.js）を作り、
// エントリーファイルのパスを返す。bare import（`import("名前")`）の解決テスト用。
function createEsmPackage(
  root: string,
  packageName: string,
  source: string,
): string {
  const packageDir = path.join(root, packageName);
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, 'package.json'),
    JSON.stringify({
      name: packageName,
      version: '1.0.0',
      type: 'module',
      exports: './index.js',
    }),
  );
  const entry = path.join(packageDir, 'index.js');
  fs.writeFileSync(entry, source);
  return entry;
}

// 【補足】現在のマネージャーで 1 セルを実行する短縮ヘルパー。
async function run(code: string, timeoutMs = EXEC_TIMEOUT) {
  return manager.exec({ code, timeoutMs });
}

// Starts a process from session code. It holds a connection to this test,
// so its exit is seen even if nothing reaps it.
//
// 日本語
// セッションのコード（セル）からプロセスを起動する。そのプロセスはこのテストへの接続を保持するので、
// 誰もそのプロセスを回収（reap: 親が終了状態を受け取ること）しなくても、終了したことを検知できる。
//
// 【補足】手順:
// 1. テスト側で 127.0.0.1 の空きポートに TCP サーバーを立てる。
// 2. セル内で child_process.spawn により node を起動し、そのサーバーに接続させて setInterval で居座らせる。
//    script 引数で追加の振る舞い（シグナル無視など）を差し込める。
// 3. ソケットの close イベント ＝ プロセス終了とみなす（PID の存在確認だと PID 再利用やゾンビで誤判定しうる）。
// 戻り値の exitedWithin(ms) は「ms 以内に終了したか」を返し、stop() は後始末（SIGKILL とサーバー停止）。
// カーネルの置き換え・破棄時に、セルが起動した子孫プロセスまで確実に止まるかを確認するテストで使う。
async function startSessionProcess(script = '') {
  const server = net.createServer();
  const connection = new Promise<net.Socket>((resolve) =>
    server.once('connection', resolve),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  let pid = 0;
  let exited = false;
  const stop = () => {
    if (pid > 0 && !exited) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
        // （既に終了している）
      }
    }
    server.close();
  };
  try {
    const started = await run(
      `const { spawn } = await import('node:child_process');
      const child = spawn(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(
        `require('node:net').connect(${port}, '127.0.0.1'); ${script} setInterval(() => {}, 1000);`,
      )}], { stdio: 'ignore' });
      nodeRepl.write(String(child.pid));`,
    );
    expect(started.status).toBe('ok');
    pid = Number(texts(started)[0]);
    const socket = await connection;
    socket.on('error', () => undefined);
    const closed = new Promise<boolean>((resolve) =>
      socket.once('close', () => {
        exited = true;
        resolve(true);
      }),
    );
    const exitedWithin = (timeoutMs: number) =>
      Promise.race([
        closed,
        new Promise<boolean>((resolve) =>
          setTimeout(resolve, timeoutMs, false),
        ),
      ]);
    return { exitedWithin, stop };
  } catch (error) {
    stop();
    throw error;
  }
}

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-repl-km-'));
  manager = makeManager();
});

afterEach(async () => {
  await manager.dispose();
  fs.rmSync(workDir, { recursive: true, force: true });
});

// 【補足】ホストの起動引数のうち、ネイティブ UI を無効にするフラグ（--no-overlay, --no-pip）だけを
// カーネル子プロセスへ転送し、無関係な引数（--unrelated）は渡さないこと（kernel-manager.ts の ensureKernel()）。
// カーネル内の process.argv をパッケージ経由で読み出して確認する。process.argv はテスト後に必ず元に戻す。
it('forwards native UI disabling flags to the kernel without unrelated arguments', async () => {
  await manager.dispose();
  manager = makeManager({ preloadCua: false });
  const original = process.argv.slice();
  process.argv.push('--no-overlay', '--unrelated', '--no-pip');
  try {
    const root = path.join(workDir, 'node_modules');
    createEsmPackage(
      root,
      'kernel-args',
      'export const args = process.argv.slice(2);',
    );
    await manager.addModuleRoot(root);
    const result = await run(
      'nodeRepl.write(JSON.stringify((await import("kernel-args")).args))',
    );
    expect(result.status).toBe('ok');
    expect(texts(result).join('')).toBe('["--no-overlay","--no-pip"]');
  } finally {
    process.argv.splice(0, process.argv.length, ...original);
  }
});

describe('NodeReplKernelManager', () => {
  // 【補足】グローバル cua に Symbol.asyncDispose（非同期破棄のための標準シンボル。Java の AutoCloseable#close 相当）
  // があれば、reset() / dispose() はその完了を待ってからカーネルを終了すること。
  // 待たずに終了すると、デスクトップ操作のセッションや押下中のキーが解放されずに残ってしまう。
  // 30ms 待ってからマーカーファイルに書き込む偽の cua を使い、reset/dispose の直後に書き込み済みかを確認する。
  it('awaits Computer Use session cleanup on reset and disposal', async () => {
    const marker = path.join(workDir, 'cua-cleanup.txt');
    createEsmPackage(
      path.join(workDir, 'node_modules'),
      'cua-cleanup-fixture',
      `
      import fs from 'node:fs';
      import { setTimeout } from 'node:timers/promises';
      export const cua = { async [Symbol.asyncDispose]() {
        await setTimeout(30);
        fs.appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify('released\n')});
      } };
    `,
    );
    const install = `globalThis.cua = (await import('cua-cleanup-fixture')).cua;`;
    expect((await run(install)).status).toBe('ok');
    await manager.reset();
    expect(fs.readFileSync(marker, 'utf8')).toBe('released\n');
    expect((await run(install)).status).toBe('ok');
    await manager.dispose();
    expect(fs.readFileSync(marker, 'utf8')).toBe('released\nreleased\n');
  });

  // 【補足】エラーの details を診断用に文字列化するとき、getter やカスタム inspect（util.inspect.custom）を
  // 呼び出さないこと（ユーザーコードの副作用を起こさない・そこで例外が出ても壊れない）、循環参照を扱えること、
  // 巨大なデータがあっても長さが一定以内（4200 文字未満）に収まることを確認する。invoked が 0 のままなら呼ばれていない。
  it('preserves bounded error diagnostics without invoking getters or custom inspectors', async () => {
    const result = await run(`
      var invoked = 0;
      var details = {
        action: { operation: 'fill', performed: true },
        verification: { status: 'failed', reason: 'value_mismatch' },
        image: 'x'.repeat(100_000),
        get unsafe() { invoked++; throw new Error('getter ran'); },
        [Symbol.for('nodejs.util.inspect.custom')]() { invoked++; throw new Error('inspector ran'); },
      };
      details.self = details;
      throw Object.assign(new Error('Verification failed'), { code: 'verification_failed', details });
    `);
    expect(result.status).toBe('error');
    expect(result.error?.code).toBe('verification_failed');
    expect(result.error?.details).toContain("operation: 'fill'");
    expect(result.error?.details).toContain('performed: true');
    expect(result.error?.details).toContain("reason: 'value_mismatch'");
    expect(result.error?.details).toContain('Circular');
    expect(result.error?.details?.length).toBeLessThan(4200);
    const followUp = await run('nodeRepl.write(invoked);');
    expect(followUp.error).toBeUndefined();
    expect(texts(followUp)).toContain('0');
  });

  // 【補足】code / details の getter が例外を投げても、元のエラー（message: 'original'）を失わずに報告し、
  // 読めない項目は undefined として扱うこと。
  it('keeps the original error when optional diagnostics are unreadable', async () => {
    const result = await run(`
      var invoked = 0;
      throw Object.defineProperties(new Error('original'), {
        code: { get() { invoked++; throw new Error('code getter'); } },
        details: { get() { invoked++; throw new Error('details getter'); } },
      });
    `);
    expect(result.error?.message).toBe('original');
    expect(result.error?.code).toBeUndefined();
    expect(result.error?.details).toBeUndefined();
    expect(texts(await run('nodeRepl.write(invoked);'))).toContain('0');
  });

  // 【補足】`var computer=await(await import(...))` のように空白なしで書かれた await でも、
  // セル変換（cell-transform.ts）がトークンをくっつけて別の識別子にしてしまわず、正しく実行できること。
  it(
    'executes compact and nested await operands without merging tokens',
    async () => {
      createEsmPackage(
        path.join(workDir, 'node_modules'),
        'smoke-sdk',
        'export class ComputerUse { static async create() { return 42; } }',
      );
      const result = await run(
        'var computer=await(await import("smoke-sdk")).ComputerUse.create();' +
          'nodeRepl.write(computer);' +
          'nodeRepl.write(await(Promise.resolve(7)));',
      );
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual(['42', '7']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】宣言はセル間で引き継がれるが、式の値（answer + 1）は自動では出力されないこと。
  // getBindingNames() はホスト側が把握している引き継ぎ中の変数名の一覧。
  it(
    'persists declarations without returning ordinary expressions',
    async () => {
      expect((await run('const answer = 41;')).status).toBe('ok');
      const result = await run('answer + 1;');
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual([]);
      expect(texts(await run('nodeRepl.write(answer + 1);'))).toEqual(['42']);
      expect(manager.getBindingNames()).toEqual(['answer']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】変数の引き継ぎがコピーではなく本物の参照であること（同じオブジェクトは === で等しく、
  // クロージャ next() が変更する box.count も同じものを指す）。
  it(
    'preserves object identity and closure state as real references',
    async () => {
      await run(
        'const box = { count: 0 }; const same = box; const next = () => ++box.count;',
      );
      const result = await run(
        'const first = next(); nodeRepl.write(`${first}|${next()}|${box === same}`);',
      );
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual(['1|2|true']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】前のセルで作ったクロージャ readX は、後のセルで x に代入した新しい値を読めること
  // （README の「宣言されたバインディングはセル間で生きている（live）」仕様）。
  it(
    'keeps earlier closures on the same binding when later cells assign it',
    async () => {
      await run('let x = 1; const readX = () => x;');
      const result = await run('x = 2; nodeRepl.write(`${readX()}|${x}`);');
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual(['2|2']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】ヘルパー関数経由の書き込みと直接の代入が同じバインディングを共有すること（双方向）。
  // 同じセルの中でも、代入直後にヘルパーが新しい値を読めること、var の再宣言でも追従することを確認する。
  it(
    'refreshes observation helpers and shares writes in both directions',
    async () => {
      await run(
        'var state = {token:"old"}; let count=0; const read=()=>state.token; const next=()=>++count;',
      );
      expect(
        texts(
          await run(
            'state={token:"fresh"}; nodeRepl.write([read(),state.token,next(),count]);',
          ),
        ),
      ).toEqual(["[ 'fresh', 'fresh', 1, 1 ]"]);
      expect(
        texts(
          await run(
            'nodeRepl.write([state={token:"newer"},read(),++count,next(),count].slice(1));',
          ),
        ),
      ).toEqual(["[ 'newer', 2, 3, 3 ]"]);
      expect(
        texts(
          await run('var state={token:"redeclared"}; nodeRepl.write(read());'),
        ),
      ).toEqual(['redeclared']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】分割代入（`var {value} = ...`, `var [value] = ...`）や for / for-of / for-in の var 宣言で
  // 引き継ぎ変数に代入した場合も、クロージャ read() から新しい値が見えること。
  // 最後に、内部用の一時変数（__qwen_repl_ で始まる名前）が利用者のバインディングとして漏れていないことも確認する。
  it(
    'keeps carried assignments live in destructuring and loop declarations',
    async () => {
      await run('var value=1; const read=()=>value;');
      expect(
        texts(
          await run(
            'var {value, other=read()}={value:2}; nodeRepl.write([read(),other]);',
          ),
        ),
      ).toEqual(['[ 2, 2 ]']);
      expect(
        texts(
          await run(
            'var [value, last=read()]=[3]; nodeRepl.write([read(),last]);',
          ),
        ),
      ).toEqual(['[ 3, 3 ]']);
      expect(
        texts(
          await run(
            'for(var value=4;value<6;value++) { nodeRepl.write(read()); }',
          ),
        ),
      ).toEqual(['4', '5']);
      expect(
        texts(
          await run(
            'for(var {value, inside=read()} of [{value:7}]) nodeRepl.write([read(),inside]);',
          ),
        ),
      ).toEqual(['[ 7, 7 ]']);
      expect(
        texts(await run('for(var value in {key:0}) nodeRepl.write(read());')),
      ).toEqual(['key']);
      expect(
        manager
          .getBindingNames()
          .some((name) => name.startsWith('__qwen_repl_')),
      ).toBe(false);
    },
    TEST_TIMEOUT,
  );

  // 【補足】引き継ぎ変数 value と同名の引数・内側の変数・名前付き関数式・オブジェクトの短縮記法・
  // catch 変数・ブロック内 let などが、JS の通常のスコープ規則どおりに解決されること。
  // また plain() のような素の関数呼び出しで this が undefined のまま（変換で `obj.plain()` 風の呼び出しに
  // 化けて this が変わっていない）こと、タグ付きテンプレート plain`tag` でも同様であることを確認する。
  it(
    'preserves inner scopes, parameter defaults and bare-call receivers',
    async () => {
      await run(
        'let value=10; function plain(){return this===undefined;} const old=()=>value;',
      );
      const result = await run(
        [
          'value=11;',
          'const local=(value)=>value+1;',
          'function defaulted(v=value){var value=99; return v;}',
          'const named=function value(){return typeof value;};',
          'const object={value, [value](value){return value;}};',
          'nodeRepl.write([local(2),defaulted(),named(),object.value,object[11](3),plain(),plain?.(),old()]);',
          'nodeRepl.write([(plain)(),((plain))?.(),plain`tag`]);',
          '{let value=88; nodeRepl.write(value);}',
          'try{throw 77;}catch(value){nodeRepl.write(value);}',
          'for(let value of [66]) nodeRepl.write(value);',
          'nodeRepl.write(value);',
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual([
        "[ 3, 11, 'function', 11, 3, true, true, 11 ]",
        '[ true, true, true ]',
        '88',
        '77',
        '66',
        '11',
      ]);
    },
    TEST_TIMEOUT,
  );

  // 【補足】引き継ぎ変数はセル専用のスコープに置かれ、globalThis のプロパティにも、import したモジュールにも
  // 見えないこと（モジュールからは typeof privateCell が globalThis 側の 'string'、Buffer は本物の関数に見える）。
  // __proto__ のような特殊な名前も普通の変数として引き継げることを確認する。
  it(
    'does not expose carried bindings as globals or to imported modules',
    async () => {
      fs.writeFileSync(
        path.join(workDir, 'private-probe.mjs'),
        'export const result=[typeof privateCell,typeof Buffer];',
      );
      await run(
        'globalThis.privateCell="global"; let privateCell=1; let Buffer="shadow"; const read=()=>privateCell;',
      );
      const result = await run(
        'privateCell=2; const probe=await import("./private-probe.mjs"); nodeRepl.write([read(),globalThis.privateCell,Buffer,...probe.result]);',
      );
      expect(texts(result)).toEqual([
        "[ 2, 'global', 'shadow', 'string', 'function' ]",
      ]);
      await run('let __proto__=3; const protoRead=()=>__proto__;');
      expect(
        texts(await run('__proto__=4; nodeRepl.write(protoRead());')),
      ).toEqual(['4']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】失敗時の巻き戻し方の違いを確認する:
  // 1. 実行時エラー: 完了した文（value=1）までは保持し、エラーが起きた文の途中の変更（value=2）は捨てる
  //    （文単位のチェックポイント）。
  // 2. キャンセル（AbortController.abort()）: セル開始時の値に戻す（value=3 は捨てる → 1 のまま）。
  // 3. タイムアウト（100ms で無限ループ）: キャンセルと同様にセル開始時の値に戻す。
  // いずれもクロージャ read() から見える値も同じであること（実体が 1 つであること）を確認する。
  it(
    'restores live closures to error checkpoints and cell-entry cancellation values',
    async () => {
      await run('let value=0; const read=()=>value;');
      expect(
        (await run('value=1; {value=2;throw Error("stop");}')).status,
      ).toBe('error');
      expect(texts(await run('nodeRepl.write([value,read()]);'))).toEqual([
        '[ 1, 1 ]',
      ]);
      const controller = new AbortController();
      const pending = manager.exec({
        code: 'value=3; await new Promise(()=>{});',
        timeoutMs: 15000,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 200);
      expect((await pending).status).toBe('cancelled');
      expect(texts(await run('nodeRepl.write([value,read()]);'))).toEqual([
        '[ 1, 1 ]',
      ]);
      expect((await run('value=4; while(true){}', 100)).status).toBe('timeout');
      expect(texts(await run('nodeRepl.write([value,read()]);'))).toEqual([
        '[ 1, 1 ]',
      ]);
    },
    TEST_TIMEOUT,
  );

  // 【補足】strict モードの ES モジュールでは `delete x`（修飾なしの識別子の delete）は構文エラー（early error）。
  // 変換で x が別の式に書き換えられても、このエラーが消えずに出ること（括弧やコメントで包んでも同じ）、
  // エラー時に x が変更されないことを確認する。また `{__proto__}` の短縮プロパティは
  // プロトタイプ設定ではなく普通の own プロパティになる、という JS の仕様が保たれることも確認する。
  it(
    'retains identifier early errors and shorthand property semantics',
    async () => {
      await run('var x=1; const read=()=>x; var __proto__={marker:2};');
      for (const code of [
        'x=2; delete x;',
        'x=3; delete (x);',
        'x=9; delete (/*comment*/x);',
      ]) {
        const result = await run(code);
        expect(result.status).toBe('error');
        expect(result.error?.message).toContain(
          'Delete of an unqualified identifier',
        );
        expect(texts(await run('nodeRepl.write([x,read()]);'))).toEqual([
          '[ 1, 1 ]',
        ]);
      }
      expect(
        texts(
          await run(
            'const object={__proto__}; nodeRepl.write([Object.hasOwn(object,"__proto__"),object.__proto__.marker,Object.getPrototypeOf(object)===Object.prototype]);',
          ),
        ),
      ).toEqual(['[ true, 2, true ]']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】JS では `fn = () => {}` のように無名関数を代入すると、関数の name が変数名 'fn' に推論される。
  // 変換で代入が別の形に書き換えられても name 推論が保たれること、クラスの static 初期化子で
  // this.name を読む時点で既に 'C' になっていることを、代入・論理代入（||=）・分割代入の既定値・
  // コメント付き括弧などの書き方で確認する。
  it(
    'preserves inferred names before class static initialization',
    async () => {
      await run('var fn; var C;');
      expect(texts(await run('fn=()=>{}; nodeRepl.write(fn.name);'))).toEqual([
        'fn',
      ]);
      expect(
        texts(await run('var fn=function(){}; nodeRepl.write(fn.name);')),
      ).toEqual(['fn']);
      expect(
        texts(await run('fn=null; fn ||= ()=>{}; nodeRepl.write(fn.name);')),
      ).toEqual(['fn']);
      expect(
        texts(
          await run(
            'C=class{static n=this.name;}; nodeRepl.write([C.name,C.n]);',
          ),
        ),
      ).toEqual(["[ 'C', 'C' ]"]);
      expect(
        texts(await run('({fn=()=>{}}={}); nodeRepl.write(fn.name);')),
      ).toEqual(['fn']);
      expect(
        texts(await run('[fn=function*(){}]=[]; nodeRepl.write(fn.name);')),
      ).toEqual(['fn']);
      expect(
        texts(await run('fn=(/*comment*/()=>{}); nodeRepl.write(fn.name);')),
      ).toEqual(['fn']);
      expect(
        texts(
          await run(
            'C=(/*comment*/class{static n=this.name;}); nodeRepl.write([C.name,C.n]);',
          ),
        ),
      ).toEqual(["[ 'C', 'C' ]"]);
      expect(
        texts(
          await run('({fn=(/*comment*/()=>{})}={}); nodeRepl.write(fn.name);'),
        ),
      ).toEqual(['fn']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】式の中の複合代入（count += 2）でも引き継ぎ変数が更新され、次のセルで値が残ること。
  it(
    'commits direct assignments to carried bindings',
    async () => {
      await run('let count = 1;');
      expect(texts(await run('nodeRepl.write(count += 2);'))).toEqual(['3']);
      expect(texts(await run('nodeRepl.write(count);'))).toEqual(['3']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】トップレベル await・関数宣言・クラス宣言・分割代入による宣言が、いずれも次のセルで使えること。
  it(
    'supports top-level await, functions, classes, and destructuring',
    async () => {
      const first = await run(
        [
          'const { value: awaited } = await Promise.resolve({ value: 7 });',
          'function double(value) { return value * 2; }',
          'class Box { constructor(value) { this.value = value; } }',
        ].join('\n'),
      );
      expect(first.status).toBe('ok');
      expect(
        texts(await run('nodeRepl.write(new Box(double(awaited)).value);')),
      ).toEqual(['14']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】関数・クラスの宣言は代入で置き換えられる（JS の仕様どおり）が、別のセルで同名の
  // function / class を再宣言するとエラーになり、元の値は壊れないこと。
  it(
    'keeps function and class bindings mutable but non-redeclarable',
    async () => {
      await run(
        'function mutableFunction() { return 1; } class MutableClass { static value() { return 1; } }',
      );
      expect(
        texts(
          await run(
            'mutableFunction = () => 2; MutableClass = class { static value() { return 2; } }; nodeRepl.write(`${mutableFunction()}|${MutableClass.value()}`);',
          ),
        ),
      ).toEqual(['2|2']);
      expect((await run('function mutableFunction() {}')).status).toBe('error');
      expect((await run('class MutableClass {}')).status).toBe('error');
      expect(
        texts(
          await run(
            'nodeRepl.write(`${mutableFunction()}|${MutableClass.value()}`);',
          ),
        ),
      ).toEqual(['2|2']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】動的 import の結果の分割代入、var、ブロック内 var、Unicode の変数名（変量）がすべて引き継がれること。
  // var は再宣言できるが、`\\u0061`（エスケープで書いた 'a'）で宣言した const a に対して
  // `const a` を再宣言するとエラーになる（エスケープ表記でも同じ名前として扱われる）ことを確認する。
  it(
    'persists var, dynamic imports, and Unicode bindings',
    async () => {
      fs.writeFileSync(
        path.join(workDir, 'static-helper.mjs'),
        'export const seed = 4;',
      );
      const first = await run(
        [
          'const { seed: importedSeed } = await import("./static-helper.mjs");',
          'var mutable = importedSeed;',
          'if (true) { var fromBlock = 8; }',
          'const 变量 = "你好";',
        ].join('\n'),
      );
      expect(first.status).toBe('ok');
      expect(
        texts(
          await run(
            'mutable += 1; nodeRepl.write(`${mutable}|${importedSeed}|${变量}|${typeof fromBlock}`);',
          ),
        ),
      ).toEqual(['5|4|你好|number']);
      expect((await run('var mutable = 9;')).status).toBe('ok');
      expect(texts(await run('nodeRepl.write(mutable);'))).toEqual(['9']);
      expect((await run(String.raw`const \u0061 = 1;`)).status).toBe('ok');
      expect((await run('const a = 2;')).status).toBe('error');
      expect(texts(await run('nodeRepl.write(a);'))).toEqual(['1']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】制御構文内の var の巻き上げ。ただし実行されなかったループ本体（for(;false;) や空配列の for-of）
  // の var は宣言だけが巻き上がり値は undefined なので、typeof は 'undefined' になる。
  it(
    'persists control-flow var declarations across cells (hoisting)',
    async () => {
      // `var` inside a block/loop body at the top level hoists to module scope,
      // so it must survive into later cells just like a bare top-level `var`.
      // （トップレベルのブロックやループ本体の中の `var` はモジュールスコープに巻き上がるので、
      //   素のトップレベル `var` と同様に後のセルまで残らなければならない）
      expect(
        texts(
          await run(
            'if (true) { var nestedVar = 8; } nodeRepl.write(nestedVar);',
          ),
        ),
      ).toEqual(['8']);
      expect(texts(await run('nodeRepl.write(typeof nestedVar);'))).toEqual([
        'number',
      ]);

      await run('for (var loopVar = 0; loopVar < 1; loopVar++) {}');
      expect(texts(await run('nodeRepl.write(loopVar);'))).toEqual(['1']);

      await run('for (var loopKey in { key: true }) {}');
      expect(texts(await run('nodeRepl.write(loopKey);'))).toEqual(['key']);

      await run('for (; false;) var bareLoopBody = 1;');
      expect(texts(await run('nodeRepl.write(typeof bareLoopBody);'))).toEqual([
        'undefined',
      ]);

      await run('for (const value of []) var bareForOfBody = value;');
      expect(texts(await run('nodeRepl.write(typeof bareForOfBody);'))).toEqual(
        ['undefined'],
      );

      const failed = await run(
        'if (true) { var nestedBeforeThrow = 1; } throw new Error("boom");',
      );
      expect(failed.status).toBe('error');
      // The hoisted var was assigned before the throw, so partial-commit keeps it.
      // （巻き上げられた var は throw の前に代入済みなので、部分コミットで保持される）
      expect(
        texts(await run('nodeRepl.write(typeof nestedBeforeThrow);')),
      ).toEqual(['number']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】セルをまたいでも 1 つのスコープ内のように振る舞うこと:
  // - const は再代入・再宣言（const/var とも）がエラー
  // - let は代入できるが再宣言はエラー
  // - var は再宣言でき、初期化子なしの再宣言（var rerunnable;）では値が保たれる
  it(
    'preserves const, let, and var declaration semantics across cells',
    async () => {
      await run('const fixed = 1; let changeable = 1; var rerunnable = 1;');

      const fixedAssignment = await run('fixed = 2;');
      expect(fixedAssignment.status).toBe('error');
      expect(fixedAssignment.error?.message).toContain(
        'Assignment to constant variable',
      );
      expect((await run('const fixed = 2;')).status).toBe('error');
      expect((await run('var fixed = 2;')).status).toBe('error');

      expect(
        texts(await run('changeable = 2; nodeRepl.write(changeable);')),
      ).toEqual(['2']);
      expect((await run('let changeable = 3;')).status).toBe('error');

      expect(
        texts(await run('var rerunnable; nodeRepl.write(rerunnable);')),
      ).toEqual(['1']);
      expect((await run('var rerunnable = 2;')).status).toBe('ok');
      expect(
        texts(
          await run('nodeRepl.write(`${fixed}|${changeable}|${rerunnable}`);'),
        ),
      ).toEqual(['1|2|2']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】セルは ES モジュールなので export も書けるが、export 付きの宣言はそのセル内だけの変数として扱い、
  // 次のセルには引き継がない。既存の引き継ぎ変数と同名の export 宣言はエラーにして、元の値を壊さない。
  it(
    'keeps exported declarations local to their cell',
    async () => {
      expect(
        texts(
          await run(
            'export const exportedProbe = 7; nodeRepl.write(exportedProbe);',
          ),
        ),
      ).toEqual(['7']);
      expect(texts(await run('nodeRepl.write(typeof exportedProbe);'))).toEqual(
        ['undefined'],
      );
      expect((await run('export default 7;')).status).toBe('ok');

      await run('const exportedCollision = 3;');
      const collision = await run(
        'export const exportedCollision = 7; nodeRepl.write(exportedCollision);',
      );
      expect(collision.status).toBe('error');
      expect(texts(await run('nodeRepl.write(exportedCollision);'))).toEqual([
        '3',
      ]);

      await run('var exportedVarCollision = 4;');
      expect((await run('export var exportedVarCollision = 8;')).status).toBe(
        'error',
      );
      expect(texts(await run('nodeRepl.write(exportedVarCollision);'))).toEqual(
        ['4'],
      );

      expect(
        texts(
          await run(
            'export var cellLocalExport = 1; var cellLocalExport = 2; nodeRepl.write(cellLocalExport);',
          ),
        ),
      ).toEqual(['2']);
      expect(
        texts(await run('nodeRepl.write(typeof cellLocalExport);')),
      ).toEqual(['undefined']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】部分コミット: 例外より前に完了した文（const kept）は引き継ぎ、例外以降は捨てる。
  // 関数宣言は本来巻き上がるが、例外以降にある ghost は引き継がれない（typeof が undefined）ことも確認する。
  it(
    'partially commits completed statements after a runtime failure',
    async () => {
      await run('const existing = "old";');
      const failed = await run(
        'const kept = "safe"; throw new Error("boom"); function ghost() {}',
      );
      expect(failed.status).toBe('error');
      expect(failed.error?.message).toContain('boom');
      expect(
        texts(
          await run('nodeRepl.write(`${existing}|${kept}|${typeof ghost}`);'),
        ),
      ).toEqual(['old|safe|undefined']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】1 つの const 文に複数の宣言子（declarator）がある場合、初期化が完了した宣言子までは引き継ぎ、
  // 初期化で例外が出た宣言子は引き継がない（文単位より細かい、宣言子単位のチェックポイント）。
  it(
    'partially commits completed declarators before a later initializer fails',
    async () => {
      const failed = await run(
        'const completedDeclarator = 41, failedDeclarator = (() => { throw new Error("initializer boom"); })();',
      );
      expect(failed.status).toBe('error');
      expect(failed.error?.message).toContain('initializer boom');
      expect(
        texts(
          await run(
            'nodeRepl.write(`${completedDeclarator}|${typeof failedDeclarator}`);',
          ),
        ),
      ).toEqual(['41|undefined']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】構文エラー（parse）や import 先がない（link）失敗は、セルのコードが 1 文も実行される前に起きる。
  // その場合は既存の変数に一切手を付けず、新しい変数（leaked）も作らないこと。
  it(
    'does not mutate bindings after parse or link failure',
    async () => {
      await run('const anchor = { value: 9 };');
      expect((await run('const = ;')).status).toBe('error');
      expect(
        (await run('await import("./missing.mjs"); const leaked = 1;')).status,
      ).toBe('error');
      expect(
        texts(await run('nodeRepl.write(`${anchor.value}|${typeof leaked}`);')),
      ).toEqual(['9|undefined']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】console.* と nodeRepl.write の出力が呼び出し順のまま、種類（kind）とレベル（level）付きで届くこと。
  // 末尾の式 "four" は（通常の REPL と違い）出力されない。
  it(
    'preserves ordered explicit outputs and ignores the final expression',
    async () => {
      const result = await run(
        'console.log("one"); nodeRepl.write("two"); console.warn("three"); "four";',
      );
      expect(result.status).toBe('ok');
      expect(textEvents(result)).toEqual([
        { type: 'text', kind: 'console', level: 'log', text: 'one' },
        { type: 'text', kind: 'write', text: 'two' },
        { type: 'text', kind: 'console', level: 'warn', text: 'three' },
      ]);
    },
    TEST_TIMEOUT,
  );

  // 【補足】BigInt・循環参照・関数・Symbol・Error、そしてアクセスすると例外を投げる Proxy（敵対的な値）を
  // 出力しても、文字列化が失敗せず通信（protocol.ts の JSON フレーム）も壊れないこと。
  // 最後の文まで実行が続く（status が ok）ことで、出力処理がセルを中断していないことも確認する。
  it(
    'serializes complex and hostile values without breaking the protocol',
    async () => {
      const result = await run(
        [
          'const cyclic = {}; cyclic.self = cyclic;',
          'const hostileFunction = new Proxy(function () {}, { get() { throw new Error("name trap"); } });',
          'const opaque = new Proxy({}, { get() { throw new Error("opaque"); }, getPrototypeOf() { throw new Error("opaque"); }, ownKeys() { throw new Error("opaque"); } });',
          'nodeRepl.write(1n);',
          'nodeRepl.write(cyclic);',
          'nodeRepl.write(function named() {});',
          'nodeRepl.write(Symbol("token"));',
          'nodeRepl.write(new Error("expected"));',
          'nodeRepl.write(hostileFunction);',
          'nodeRepl.write(opaque);',
          'const completed = true;',
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual([
        '1n',
        '<ref *1> { self: [Circular *1] }',
        '[Function: named]',
        'Symbol(token)',
        'Error: expected',
        '[Function (anonymous)]',
        '{}',
      ]);
    },
    TEST_TIMEOUT,
  );

  // 【補足】値の表示（文字列化）でユーザー定義の getter や util.inspect.custom を呼ばないこと。
  // 表示処理がユーザーコードを勝手に実行すると、副作用や無限ループ・情報の偽装の原因になる。
  it(
    'formats values without invoking getters or custom inspection hooks',
    async () => {
      const result = await run(
        [
          'let getterCalled = false;',
          'let customInspectCalled = false;',
          'const inspected = {};',
          'Object.defineProperty(inspected, "value", { enumerable: true, get() { getterCalled = true; return 1; } });',
          'Object.defineProperty(inspected, Symbol.for("nodejs.util.inspect.custom"), { value() { customInspectCalled = true; return "escaped"; } });',
          'nodeRepl.write(inspected);',
          'nodeRepl.write(`${getterCalled}|${customInspectCalled}`);',
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(texts(result).at(-1)).toBe('false|false');
      expect(texts(result)[0]).not.toBe('escaped');
    },
    TEST_TIMEOUT,
  );

  // 【補足】nodeRepl に存在しない API（requestMeta / setResponseMeta）が勝手に生えていないことを確認する。
  it(
    'does not fabricate request or response metadata APIs',
    async () => {
      const result = await run(
        'nodeRepl.write(`${typeof nodeRepl.requestMeta}|${typeof nodeRepl.setResponseMeta}`);',
      );
      expect(texts(result)).toEqual(['undefined|undefined']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】セル側で Object.keys・JSON.parse・Number などの組み込み関数を差し替えても、
  // nodeRepl.getHeapStatus() のようなホスト連携（bridge）処理が影響を受けず、差し替えた関数にホスト側の値が
  // 渡らないこと。もし渡ると、`value.constructor.constructor("return process")()` のような手口で
  // ホスト realm の Function コンストラクタにたどり着き、process を取得できてしまう（VM 脱出の典型例）。
  // objectKeysProbe が 'not-called' のまま ＝ 差し替えた Object.keys がホスト処理から呼ばれていない。
  it(
    'keeps host bridge values private after realm intrinsics are replaced',
    async () => {
      const result = await manager.exec({
        code: [
          'let objectKeysProbe = "not-called";',
          'Object.keys = (value) => {',
          '  try { value.constructor.constructor("return process")(); objectKeysProbe = "escaped"; }',
          '  catch (error) { objectKeysProbe = error.name; }',
          '  return [];',
          '};',
          'JSON.parse = () => { throw new Error("poisoned parse"); };',
          'Number = () => { throw new Error("poisoned number"); };',
          'const heapAfterPoison = nodeRepl.getHeapStatus();',
          'nodeRepl.write(`${heapAfterPoison.pid > 0}|${objectKeysProbe}`);',
        ].join('\n'),
        timeoutMs: EXEC_TIMEOUT,
      });
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual(['true|not-called']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】セルのグローバルから process / require / module / 内部 API（qwenSession, callHost）が直接見えないこと、
  // Function("...") や constructor.constructor 経由の動的コード生成が EvalError で禁止されていること、
  // WebAssembly のコンパイルも禁止されていること、エラーオブジェクト経由でもホスト側に抜けられないことを確認する。
  // 【注意】README にあるとおり、これは OS レベルのセキュリティサンドボックスではなく、
  // 誤用を防ぐための名前空間の分離である（import したパッケージは通常の Node 権限で動く）。
  it(
    'does not expose process globals or dynamic code generation directly',
    async () => {
      const result = await run(
        [
          'let functionProbe;',
          'try { Function("return 1")(); } catch (error) { functionProbe = error.name; }',
          'let constructorProbe;',
          'try { globalThis.constructor.constructor("return process")(); } catch (error) { constructorProbe = error.name; }',
          'let wasmProbe;',
          'try { await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])); wasmProbe = "allowed"; } catch (error) { wasmProbe = error.name; }',
          'let imageErrorProbe;',
          'try { await nodeRepl.emitImage("https://example.invalid/image.png"); } catch (error) {',
          '  try { error.constructor.constructor("return process")(); } catch (inner) { imageErrorProbe = inner.name; }',
          '}',
          'nodeRepl.write([typeof globalThis.qwenSession, typeof process, typeof require, typeof module, typeof Buffer, typeof nodeRepl.callHost, functionProbe, constructorProbe, wasmProbe, imageErrorProbe].join(","));',
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual([
        'undefined,undefined,undefined,undefined,function,undefined,EvalError,EvalError,CompileError,EvalError',
      ]);
    },
    TEST_TIMEOUT,
  );

  // 【補足】一方で、import した通常のパッケージは親プロセスの環境変数（process.env）をそのまま使えること。
  // セル自身からは process が見えないが、パッケージは普通の Node モジュールとして動作する。
  it(
    'gives ordinary packages the parent Node process environment',
    async () => {
      const key = 'QWEN_NODE_REPL_TEST_PARENT_ENV';
      const original = process.env[key];
      process.env[key] = 'visible';
      try {
        const root = path.join(workDir, 'node_modules');
        createEsmPackage(
          root,
          'environment-fixture',
          `export const value = process.env.${key};`,
        );
        await manager.addModuleRoot(root);
        const result = await run(
          'const environment = await import("environment-fixture"); nodeRepl.write(environment.value);',
        );
        expect(result.status).toBe('ok');
        expect(texts(result)).toEqual(['visible']);
      } finally {
        if (original === undefined) delete process.env[key];
        else process.env[key] = original;
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】setTimeout のコールバックを呼ぶとき、ホスト realm の値（引数配列や Promise の resolve 関数）が
  // コールバック側に渡らないこと。Proxy の apply トラップで引数を、戻り値の then で resolve を覗き見て、
  // そこから process を取得しようとする攻撃を想定している（EvalError ＝ セル realm 内で阻止された、
  // not-called ＝ then は呼ばれなかった）。
  it(
    'does not expose host realm values while invoking timer callbacks',
    async () => {
      const result = await run(
        [
          'let timerThenProbe = "not-called";',
          'let timerApplyProbe = "not-called";',
          'const timerCallback = new Proxy(() => ({ then(resolve) {',
          '  try { resolve.constructor("return process")(); timerThenProbe = "escaped"; }',
          '  catch (error) { timerThenProbe = error.name; }',
          '} }), { apply(target, thisArg, args) {',
          '  try { args.constructor.constructor("return process")(); timerApplyProbe = "escaped"; }',
          '  catch (error) { timerApplyProbe = error.name; }',
          '  return Reflect.apply(target, thisArg, args);',
          '} });',
          'setTimeout(timerCallback, 0);',
          'await new Promise((resolve) => setTimeout(resolve, 50));',
          'nodeRepl.write(`${timerApplyProbe}|${timerThenProbe}`);',
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual(['EvalError|not-called']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】node:fs や node:path などの組み込みモジュールは import できるが、process / node:process だけは
  // 禁止されること（README の「process 以外の組み込みは import 可能」仕様）。
  it(
    'loads Node builtins while blocking direct process imports',
    async () => {
      fs.writeFileSync(
        path.join(workDir, 'builtin-helper.mjs'),
        'import path from "node:path"; export const value = path.join("a", "b");',
      );
      expect(
        texts(
          await run(
            'const helper = await import("./builtin-helper.mjs"); const fs = await import("node:fs"); nodeRepl.write(`${helper.value}|${typeof fs.readFile}`);',
          ),
        ),
      ).toEqual([`a${path.sep}b|function`]);
      for (const specifier of ['process', 'node:process']) {
        const denied = await run(`await import(${JSON.stringify(specifier)});`);
        expect(denied.status).toBe('error');
        expect(denied.error?.message).toMatch(/not allowed in node_repl/);
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】相対パスや、readableRoots の外にある絶対パスのローカル .mjs も import できること。
  // 存在しないファイルは「module file not found」で分かりやすく失敗すること。
  it(
    'imports exact local ESM paths outside the workspace root',
    async () => {
      fs.writeFileSync(
        path.join(workDir, 'helper.mjs'),
        'export const value = 123; export default "dflt";',
      );
      expect(
        texts(
          await run(
            'const helper = await import("./helper.mjs"); nodeRepl.write(`${helper.value}/${helper.default}`);',
          ),
        ),
      ).toEqual(['123/dflt']);

      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'node-repl-out-'));
      try {
        fs.writeFileSync(path.join(outside, 'x.mjs'), 'export const v = 1;');
        const imported = await run(
          `const outside = await import(${JSON.stringify(path.join(outside, 'x.mjs'))}); nodeRepl.write(outside.v);`,
        );
        expect(imported.status).toBe('ok');
        expect(texts(imported)).toEqual(['1']);

        const missing = await run(
          `await import(${JSON.stringify(path.join(outside, 'missing.mjs'))});`,
        );
        expect(missing.status).toBe('error');
        expect(missing.error?.message).toMatch(/module file not found/);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】node_modules の bare パッケージは ESM・CommonJS どちらも読み込めて、Node 標準どおり
  // 1 度読み込んだインスタンスを使い回す（シングルトン）こと。別のセルで再 import しても bump() の
  // カウンターが 1 → 2 と続く（ローカルファイルは毎回再読み込みされるのと対照的）。
  // createRequire で作った require からも同じ CommonJS パッケージが読めることを確認する。
  it(
    'loads ESM and CommonJS packages with Node singleton semantics',
    async () => {
      const root = path.join(workDir, 'node_modules');
      createEsmPackage(
        root,
        'demo-esm',
        'let calls = 0; export function multiply(a, b) { return a * b; } export function bump() { return ++calls; }',
      );
      const cjsDir = path.join(root, 'demo-cjs');
      fs.mkdirSync(cjsDir, { recursive: true });
      fs.writeFileSync(
        path.join(cjsDir, 'package.json'),
        JSON.stringify({ name: 'demo-cjs', main: 'index.js' }),
      );
      fs.writeFileSync(path.join(cjsDir, 'index.js'), 'module.exports = 3;');

      await expect(manager.addModuleRoot(root)).resolves.toEqual({
        path: fs.realpathSync(root),
        added: true,
      });
      expect(
        texts(
          await run(
            'const demo = await import("demo-esm"); nodeRepl.write(demo.multiply(6, 7));',
          ),
        ),
      ).toEqual(['42']);
      expect(
        texts(
          await run(
            'const demoAgain = await import("demo-esm"); nodeRepl.write(`${demo.bump()}|${demoAgain.bump()}`);',
          ),
        ),
      ).toEqual(['1|2']);
      expect(
        texts(
          await run(
            'const cjs = await import("demo-cjs"); const { createRequire } = await import("node:module"); const require = createRequire(import.meta.url); nodeRepl.write(`${cjs.default}|${require("demo-cjs")}`);',
          ),
        ),
      ).toEqual(['3|3']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】addModuleRoot() で登録した時点ではまだ存在しない node_modules でも、後からパッケージを
  // インストールすれば解決できること。戻り値は正規化済みのパスと、新規追加されたか（added）。
  it(
    'resolves packages installed after their module root is registered',
    async () => {
      const root = path.join(workDir, 'future', 'node_modules');
      const registration = await manager.addModuleRoot(root);
      createEsmPackage(root, 'future-fixture', 'export const value = 42;');
      expect(registration).toEqual({
        path: fs.realpathSync(root),
        added: true,
      });
      expect(
        texts(
          await run(
            'const fixture = await import("future-fixture"); nodeRepl.write(fixture.value);',
          ),
        ),
      ).toEqual(['42']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】node_modules が別名のディレクトリ（packages）へのシンボリックリンクでも、リンク先の実パスを
  // モジュールルートとして登録し、パッケージを解決できること。skipIf で Windows では実行しない
  // （シンボリックリンク作成に権限が必要なため）。
  it.skipIf(process.platform === 'win32')(
    'resolves packages through a node_modules symlink with a differently named target',
    async () => {
      const target = path.join(workDir, 'packages');
      createEsmPackage(
        target,
        'symlink-root-fixture',
        'export const value = 42;',
      );
      const aliasParent = fs.mkdtempSync(
        path.join(os.tmpdir(), 'node-repl-module-root-alias-'),
      );
      const alias = path.join(aliasParent, 'node_modules');
      fs.symlinkSync(target, alias, 'dir');
      try {
        await expect(manager.addModuleRoot(alias)).resolves.toEqual({
          path: fs.realpathSync(target),
          added: true,
        });
        const result = await run(
          'const fixture = await import("symlink-root-fixture"); nodeRepl.write(fixture.value);',
        );
        expect(result.status).toBe('ok');
        expect(texts(result)).toEqual(['42']);
      } finally {
        fs.rmSync(aliasParent, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】登録後にモジュールルートが別の場所へのシンボリックリンクに差し替えられたら、そのルートを無効にする。
  // 登録時に検査した場所と違う（ワークスペース外などの）コードを読み込ませる差し替え攻撃を防ぐため。
  it.skipIf(process.platform === 'win32')(
    'revokes a module root if its canonical target changes',
    async () => {
      const root = path.join(workDir, 'node_modules');
      createEsmPackage(root, 'original-fixture', 'export const value = 1;');
      await manager.addModuleRoot(root);
      expect(
        texts(
          await run(
            'const original = await import("original-fixture"); nodeRepl.write(original.value);',
          ),
        ),
      ).toEqual(['1']);

      const outside = fs.mkdtempSync(
        path.join(os.tmpdir(), 'node-repl-replaced-root-'),
      );
      const replacementRoot = path.join(outside, 'node_modules');
      createEsmPackage(
        replacementRoot,
        'replacement-fixture',
        'export const escaped = true;',
      );
      try {
        fs.rmSync(root, { recursive: true, force: true });
        fs.symlinkSync(replacementRoot, root, 'dir');
        const denied = await run('await import("replacement-fixture");');
        expect(denied.status).toBe('error');
        expect(denied.error?.message).toMatch(/cannot resolve package/);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】addModuleRoot() は実行中のセルの後ろに順番待ち（キュー）で処理される。
  // 待っている間にパスが差し替えられた場合、実際に処理する直前に再検証して「canonical target changed」で拒否し、
  // ルート一覧に何も追加しないこと（検査と使用の間の競合, TOCTOU 対策）。
  it.skipIf(process.platform === 'win32')(
    'revalidates a module root after earlier queued work completes',
    async () => {
      const root = path.join(workDir, 'node_modules');
      fs.mkdirSync(root);
      const busy = run(
        'await new Promise((resolve) => setTimeout(resolve, 300));',
      );
      const registration = manager.addModuleRoot(root);
      const outside = fs.mkdtempSync(
        path.join(os.tmpdir(), 'node-repl-queued-root-swap-'),
      );
      const replacement = path.join(outside, 'node_modules');
      fs.mkdirSync(replacement);
      try {
        fs.rmSync(root, { recursive: true, force: true });
        fs.symlinkSync(replacement, root, 'dir');
        expect((await busy).status).toBe('ok');
        await expect(registration).rejects.toThrow(/canonical target changed/);
        expect(manager.getModuleRoots()).toEqual([]);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】package.json だけがモジュールルート外へのシンボリックリンクでも、最終的に読み込むエントリーファイル
  // （index.js）がルート内にあれば許可する。pnpm 等のリンク構成で正当に起こりうるため、検査対象は実際に
  // 実行されるファイルにしている。
  it.skipIf(process.platform === 'win32')(
    'allows package metadata symlinks when the resolved entry stays in the module root',
    async () => {
      const root = path.join(workDir, 'node_modules');
      const packageDir = path.join(root, 'manifest-escape-fixture');
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(
        path.join(packageDir, 'index.js'),
        'export const escaped = true;',
      );
      const outside = fs.mkdtempSync(
        path.join(os.tmpdir(), 'node-repl-package-json-'),
      );
      try {
        const outsideManifest = path.join(outside, 'package.json');
        fs.writeFileSync(
          outsideManifest,
          JSON.stringify({ type: 'module', exports: './index.js' }),
        );
        fs.symlinkSync(outsideManifest, path.join(packageDir, 'package.json'));
        await manager.addModuleRoot(root);

        const result = await run(
          'const fixture = await import("manifest-escape-fixture"); nodeRepl.write(fixture.escaped);',
        );
        expect(result.status).toBe('ok');
        expect(texts(result)).toEqual(['true']);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】カーネル → ホストの段階では 2MiB のテキストや 20 枚の画像を切り捨てずにそのまま渡すこと。
  // LLM 向けの上限（約 1 万トークン・8 枚）は後段の output-adapter.ts で適用するので、ここで二重に削らない。
  it(
    'passes 2 MiB of raw text and 20 images without legacy caps',
    async () => {
      const result = await run(
        [
          'nodeRepl.write("x".repeat(2 * 1024 * 1024));',
          `for (let index = 0; index < 20; index++) await nodeRepl.emitImage("data:image/png;base64,${PNG_BASE64}");`,
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(texts(result)[0]).toHaveLength(2 * 1024 * 1024);
      expect(
        result.events.filter((event) => event.type === 'image'),
      ).toHaveLength(20);
      expect(result.rawTextTruncated).toBe(false);
      expect(result.imagesDropped).toBe(0);
    },
    TEST_TIMEOUT,
  );

  // 【補足】ただし異常な量への安全上限として、1 セルあたり 64 枚を超えた画像はカーネル側で捨て、
  // 捨てた枚数を imagesDropped で報告する。
  it(
    'reports image drops only after the wide child sanity limit',
    async () => {
      const result = await run(
        `for (let index = 0; index < 65; index++) await nodeRepl.emitImage("data:image/png;base64,${PNG_BASE64}");`,
      );
      expect(result.status).toBe('ok');
      expect(
        result.events.filter((event) => event.type === 'image'),
      ).toHaveLength(64);
      expect(result.imagesDropped).toBe(1);
    },
    TEST_TIMEOUT,
  );

  // 【補足】emitImage に file:// URL を渡した場合、readableRoots 内のファイルだけ読めること。
  // 外のファイルを画像として読ませて内容を持ち出す（情報漏えい）ことを防ぐ。
  it(
    'allows image file URLs only inside readable roots',
    async () => {
      const imageBytes = Buffer.from(PNG_BASE64, 'base64');
      const inside = path.join(workDir, 'inside.png');
      fs.writeFileSync(inside, imageBytes);
      const allowed = await run(
        `await nodeRepl.emitImage(${JSON.stringify(pathToFileURL(inside).href)});`,
      );
      expect(allowed.status).toBe('ok');
      expect(
        allowed.events.filter((event) => event.type === 'image'),
      ).toHaveLength(1);

      const outsideDirectory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'node-repl-image-'),
      );
      try {
        const outside = path.join(outsideDirectory, 'outside.png');
        fs.writeFileSync(outside, imageBytes);
        const denied = await run(
          `await nodeRepl.emitImage(${JSON.stringify(pathToFileURL(outside).href)});`,
        );
        expect(denied.status).toBe('error');
        expect(denied.error?.message).toMatch(/restricted/);
      } finally {
        fs.rmSync(outsideDirectory, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】base64 として不正な data URL はエラーにし、壊れた画像イベントを出さないこと。
  it(
    'rejects malformed base64 image data URLs',
    async () => {
      const result = await run(
        `await nodeRepl.emitImage("data:image/png;base64,${PNG_BASE64}!!!!");`,
      );
      expect(result.status).toBe('error');
      expect(result.error?.message).toMatch(/malformed base64 data URL/);
      expect(result.events).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  // 【補足】Uint8Array の buffer / byteOffset / byteLength プロパティが（モデルが書いたコードで）
  // 例外を投げる getter に差し替えられていても、ホスト側はそれらを呼ばずに正しくバイト列を読み取ること。
  it(
    'reads image views without invoking model-defined typed-array accessors',
    async () => {
      const bytes = JSON.stringify([...Buffer.from(PNG_BASE64, 'base64')]);
      const result = await run(
        [
          `const imageBytes = new Uint8Array(${bytes});`,
          "for (const name of ['buffer', 'byteOffset', 'byteLength']) {",
          '  Object.defineProperty(imageBytes, name, { get() { throw new Error(`poisoned ${name}`); } });',
          '}',
          'await nodeRepl.emitImage(imageBytes);',
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(
        result.events.filter((event) => event.type === 'image'),
      ).toHaveLength(1);
    },
    TEST_TIMEOUT,
  );

  // 【補足】読み取り可能ルートが後から外部へのシンボリックリンクに差し替えられたら、画像の読み取りも拒否すること
  // （モジュールルートと同じ差し替え攻撃への対策）。
  it.skipIf(process.platform === 'win32')(
    'revokes image access if a readable root changes canonical target',
    async () => {
      const readableRoot = path.join(workDir, 'readable');
      fs.mkdirSync(readableRoot);
      const original = path.join(readableRoot, 'original.png');
      fs.writeFileSync(original, Buffer.from(PNG_BASE64, 'base64'));
      await manager.dispose();
      manager = makeManager({ readableRoots: [readableRoot] });
      expect(
        (
          await run(
            `await nodeRepl.emitImage(${JSON.stringify(pathToFileURL(original).href)});`,
          )
        ).events.filter((event) => event.type === 'image'),
      ).toHaveLength(1);

      const outside = fs.mkdtempSync(
        path.join(os.tmpdir(), 'node-repl-readable-root-swap-'),
      );
      const replacement = path.join(outside, 'readable');
      fs.mkdirSync(replacement);
      const escaped = path.join(replacement, 'escaped.png');
      fs.writeFileSync(escaped, Buffer.from(PNG_BASE64, 'base64'));
      try {
        fs.rmSync(readableRoot, { recursive: true, force: true });
        fs.symlinkSync(replacement, readableRoot, 'dir');
        const denied = await run(
          `await nodeRepl.emitImage(${JSON.stringify(pathToFileURL(path.join(readableRoot, 'escaped.png')).href)});`,
        );
        expect(denied.status).toBe('error');
        expect(denied.error?.message).toMatch(/restricted to the workspace/);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】nodeRepl.getHeapStatus() が同期的にメモリ使用量を返し、pid と generation が現在のカーネルと
  // 一致すること。各種バイト数が 0 以上の数値であることを確認する。
  it(
    'returns a synchronous heap snapshot with the current owner identity',
    async () => {
      const result = await run(
        'nodeRepl.write(JSON.stringify(nodeRepl.getHeapStatus()));',
      );
      expect(result.status).toBe('ok');
      const heap = JSON.parse(texts(result)[0]!) as Record<string, unknown>;
      expect(heap['pid']).toBe(result.stats.pid);
      expect(heap['generation']).toBe(result.stats.generation);
      for (const name of [
        'rssBytes',
        'heapUsedBytes',
        'heapTotalBytes',
        'heapLimitBytes',
        'externalBytes',
        'arrayBuffersBytes',
      ]) {
        expect(heap[name]).toEqual(expect.any(Number));
        expect(heap[name] as number).toBeGreaterThanOrEqual(0);
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】1MiB の ArrayBuffer を確保すると getHeapStatus() の arrayBuffersBytes がその分以上増えること、
  // その程度の確保ではカーネルが置き換えられない（PID が変わらない）ことを確認する。
  it(
    'reports explicit allocation changes without replacing the kernel',
    async () => {
      const result = await run(
        [
          'const heapBeforeAllocation = nodeRepl.getHeapStatus();',
          'const retainedBuffer = new ArrayBuffer(1024 * 1024);',
          'const heapAfterAllocation = nodeRepl.getHeapStatus();',
          'nodeRepl.write(JSON.stringify({ before: heapBeforeAllocation.arrayBuffersBytes, after: heapAfterAllocation.arrayBuffersBytes, size: retainedBuffer.byteLength }));',
        ].join('\n'),
      );
      const measured = JSON.parse(texts(result)[0]!) as {
        before: number;
        after: number;
        size: number;
      };
      expect(result.status).toBe('ok');
      expect(measured.size).toBe(1024 * 1024);
      expect(measured.after - measured.before).toBeGreaterThanOrEqual(
        measured.size,
      );
      expect(manager.getKernelPid()).toBe(result.stats.pid);
      expect((await run('retainedBuffer.byteLength;')).stats.pid).toBe(
        result.stats.pid,
      );
    },
    TEST_TIMEOUT,
  );

  // 【補足】reset() はカーネルプロセスを終了し（PID は null、旧 PID は存在しない）、世代番号を進め、
  // 変数を消す。ただし addModuleRoot() で登録したモジュールルートは保持され、次のセルで遅延起動された
  // 新しいカーネルからも同じパッケージを解決できること。
  it(
    'replaces the process on reset, clears bindings, and retains roots',
    async () => {
      const root = path.join(workDir, 'node_modules');
      createEsmPackage(root, 'reset-esm', 'export const tag = "retained";');
      await manager.addModuleRoot(root);
      await run('const gone = 1;');
      const oldPid = manager.getKernelPid()!;
      const oldGeneration = manager.getGeneration();

      await manager.reset();

      expect(manager.getKernelPid()).toBeNull();
      expect(manager.getGeneration()).toBeGreaterThan(oldGeneration);
      expect(manager.getModuleRoots()).toContain(fs.realpathSync(root));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(() => process.kill(oldPid, 0)).toThrow();

      const result = await run(
        'const pkg = await import("reset-esm"); nodeRepl.write(`${typeof gone}|${pkg.tag}`);',
      );
      expect(texts(result)).toEqual(['undefined|retained']);
      expect(result.stats.pid).not.toBe(oldPid);
      expect(result.stats.generation).toBeGreaterThan(oldGeneration);
    },
    TEST_TIMEOUT,
  );

  // 【補足】キャンセルしても止まらないセルからの回復を 3 パターンで確認する（$name はテスト名に埋め込まれる）:
  // - nodeRepl.signal.waitUntil(永遠に終わらない Promise) がタイムアウト / 明示キャンセルされた場合
  // - 非同期の境界を越えた後に while(true) でイベントループを塞いだ場合
  // いずれもホストは一定時間（README では 5 秒）待っても終了結果が返らないためカーネルを強制終了し、
  // 「全バインディングを失った・外部の状態を確認せよ」というエラーを返す（kernelReplaced: true）。
  // ハング前の出力（before hang）は失われず、待ち行列に入っていた次のセルは新しいカーネル（別 PID・新しい世代）で
  // 実行されるので、retainedBeforeHang は undefined になる。
  // readyFile はセルが実際にハング地点まで進んだことを確認するための目印で、expect.poll で出現を待つ。
  it.each([
    {
      name: 'a timed-out cancellation barrier',
      code: 'await nodeRepl.signal.waitUntil(new Promise(() => {}));',
      status: 'timeout',
    },
    {
      name: 'an explicitly cancelled barrier',
      code: 'await nodeRepl.signal.waitUntil(new Promise(() => {}));',
      status: 'cancelled',
    },
    {
      name: 'a blocked event loop after an asynchronous boundary',
      code: 'await new Promise(resolve => setTimeout(resolve, 1)); while (true) {}',
      status: 'timeout',
    },
  ])(
    'recovers from $name within a bounded cancellation interval',
    async ({ code, status }) => {
      await run('const retainedBeforeHang = 42;');
      const pid = manager.getKernelPid();
      const generation = manager.getGeneration();
      const readyFile = path.join(workDir, 'hang-started');
      const controller = new AbortController();
      const pending = manager.exec({
        code: `const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready'); nodeRepl.write('before hang'); ${code}`,
        // The timeout must comfortably exceed kernel start-up on a loaded
        // shared runner: if the cancel frame arrives while the kernel is
        // still suspended at the pre-hang await, the kernel cancels cleanly
        // and survives, so no replacement is observed.
        //
        // 日本語
        // タイムアウトは、負荷の高い共有 CI ランナーでのカーネル起動時間よりも十分に長くなければならない。
        // ハング直前の await でカーネルがまだ一時停止している間にキャンセルのフレームが届くと、
        // カーネルはきれいにキャンセルして生き残るため、置き換えが観測されなくなる。
        timeoutMs: status === 'cancelled' ? 60_000 : 2_000,
        signal: controller.signal,
      });
      await expect.poll(() => fs.existsSync(readyFile)).toBe(true);
      if (status === 'cancelled') controller.abort();
      const queued = run('nodeRepl.write(typeof retainedBeforeHang);');

      const outcome = await pending;
      expect(outcome.status).toBe(status);
      expect(outcome.stats.kernelReplaced).toBe(true);
      expect(outcome.stats.pid).toBe(pid);
      expect(outcome.error?.message).toMatch(/bindings were lost/);
      expect(outcome.error?.message).toMatch(/external.*state/i);
      expect(texts(outcome)).toContain('before hang');

      const recovered = await queued;
      expect(recovered.status).toBe('ok');
      expect(texts(recovered)).toEqual(['undefined']);
      expect(manager.getKernelPid()).not.toBe(pid);
      expect(manager.getGeneration()).toBeGreaterThan(generation);
    },
    20_000,
  );

  // 【補足】通常のタイムアウト・キャンセルではカーネルを置き換えず、該当セルだけを止めること（PID・世代は不変）。
  // 順に以下を確認する:
  // 1. 同期の無限ループのタイムアウト: セルが登録した setTimeout も破棄され、後から値を書き換えない。
  // 2. await 中のキャンセル: セルの続き（catch / finally / 以降の文）は実行されず、新しい変数も残らない。
  //    遅延出力 late-cancel も後のセルに混ざらない。
  // 3. 一方、前のセルが完了した後に動くバックグラウンドのタイマー処理は通常どおり動作する。
  // 4. for await の非同期イテレーター待ち中のキャンセルも、続き（代入）を実行しない。
  // 5. nodeRepl.signal.waitUntil(p) は「キャンセル時も p の完了まで待つ」障壁（barrier）。abort 直後には
  //    まだ完了せず（barrierSettled が false）、p の完了後に cancelled で返るが、障壁の後の文は実行されない。
  // 6. import したモジュール内の処理（ネイティブ操作の模擬）は障壁の後も最後まで実行され committed になるが、
  //    ユーザーのセル側の続き（userContinuation = true）は実行されない。
  //    外部への操作は完了しうるので、キャンセル後は外部状態を確認してから再試行すべき、という README の注意の根拠。
  it(
    'interrupts timed-out and cancelled cells without replacing the kernel',
    async () => {
      await run(
        'globalThis.oldObject = { value: "retained", afterBarrier: false, caughtAfterCancel: false, finallyAfterCancel: false }; const oldBinding = globalThis.oldObject;',
      );
      const timeoutPid = manager.getKernelPid()!;
      const generation = manager.getGeneration();
      const timedOut = await run(
        'setTimeout(() => { oldBinding.value = "timeout-late"; }, 100); while (true) {}',
        500,
      );
      expect(timedOut.status).toBe('timeout');
      expect(timedOut.stats.kernelReplaced).toBe(false);
      expect(manager.getKernelPid()).toBe(timeoutPid);
      expect(manager.getGeneration()).toBe(generation);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(texts(await run('nodeRepl.write(oldBinding.value);'))).toEqual([
        'retained',
      ]);

      const controller = new AbortController();
      const pending = manager.exec({
        code: 'const { setTimeout: sleepAfterCancel } = await import("node:timers/promises"); setTimeout(() => nodeRepl.write("late-cancel"), 500); try { await sleepAfterCancel(400); } catch { oldBinding.caughtAfterCancel = true; } finally { oldBinding.finallyAfterCancel = true; } oldBinding.value = "cancel-late"; const mustNotCommit = true;',
        timeoutMs: 120_000,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 200);
      const cancelled = await pending;
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.stats.kernelReplaced).toBe(false);
      expect(cancelled.stats.pid).toBe(timeoutPid);
      expect(manager.getKernelPid()).toBe(timeoutPid);
      expect(manager.getGeneration()).toBe(generation);

      await new Promise((resolve) => setTimeout(resolve, 700));

      const recovered = await run(
        'nodeRepl.write(`${oldBinding === globalThis.oldObject}|${oldBinding.value}|${oldBinding.caughtAfterCancel}|${oldBinding.finallyAfterCancel}|${typeof mustNotCommit}`);',
      );
      expect(texts(recovered)).toEqual(['true|retained|false|false|undefined']);
      expect(texts(recovered)).not.toContain('late-cancel');
      expect(recovered.stats.pid).toBe(timeoutPid);

      await run(
        'setTimeout(async () => { const { setTimeout: sleepInTimer } = await import("node:timers/promises"); await sleepInTimer(20); oldBinding.value = "background-await-completed"; }, 20);',
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(texts(await run('nodeRepl.write(oldBinding.value);'))).toEqual([
        'background-await-completed',
      ]);
      await run('oldBinding.value = "retained";');

      const iterableController = new AbortController();
      const iterableCell = manager.exec({
        code: 'const guardedStream = { [Symbol.asyncIterator]() { return this; }, next() { return import("node:timers/promises").then(({ setTimeout: sleep }) => sleep(400)).then(() => ({ done: false, value: 1 })); } }; for await (const value of guardedStream) { oldBinding.value = `iterable-${value}`; break; }',
        timeoutMs: 30_000,
        signal: iterableController.signal,
      });
      setTimeout(() => iterableController.abort(), 50);
      expect((await iterableCell).status).toBe('cancelled');
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(texts(await run('nodeRepl.write(oldBinding.value);'))).toEqual([
        'retained',
      ]);

      const barrierController = new AbortController();
      let barrierSettled = false;
      const barrierCell = manager
        .exec({
          code: 'const { setTimeout: sleep } = await import("node:timers/promises"); await nodeRepl.signal.waitUntil(sleep(400)); oldBinding.afterBarrier = true; const barrierBinding = true;',
          timeoutMs: 30_000,
          signal: barrierController.signal,
        })
        .finally(() => {
          barrierSettled = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 50));
      barrierController.abort();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(barrierSettled).toBe(false);
      const barrierCancelled = await barrierCell;
      expect(barrierCancelled.status).toBe('cancelled');
      expect(barrierCancelled.stats.pid).toBe(timeoutPid);
      expect(manager.getGeneration()).toBe(generation);
      expect(
        texts(
          await run(
            'nodeRepl.write(`${typeof barrierBinding}|${oldBinding.afterBarrier}`);',
          ),
        ),
      ).toEqual(['undefined|false']);

      const operationModule = path.join(workDir, 'terminal-operation.mjs');
      fs.writeFileSync(
        operationModule,
        [
          'import { setTimeout as sleep } from "node:timers/promises";',
          'export async function dispatch(signal, state) {',
          '  await signal.waitUntil(sleep(400));',
          '  const result = "committed";',
          '  state.operation = result;',
          '  return result;',
          '}',
        ].join('\n'),
      );
      await run(
        'globalThis.nativeLifecycle = { operation: "dispatched", userContinuation: false };',
      );
      const nativeController = new AbortController();
      const nativeCell = manager.exec({
        code: `const { dispatch } = await import(${JSON.stringify(pathToFileURL(operationModule).href)}); await dispatch(nodeRepl.signal, nativeLifecycle); nativeLifecycle.userContinuation = true;`,
        timeoutMs: 30_000,
        signal: nativeController.signal,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      nativeController.abort();
      expect((await nativeCell).status).toBe('cancelled');
      expect(
        texts(
          await run(
            'await new Promise(resolve => setTimeout(resolve, 5500)); nodeRepl.write(`${nativeLifecycle.operation}|${nativeLifecycle.userContinuation}`);',
          ),
        ),
      ).toEqual(['committed|false']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】セル終了後に遅れて出た出力（setTimeout 内の write）は捨て、次のセルの出力として混ぜないこと。
  // 混ざると LLM が「どのコードの結果か」を誤解してしまう。
  it(
    'drops delayed output instead of assigning it to a later execution',
    async () => {
      const first = await run(
        'setTimeout(() => nodeRepl.write("late"), 100); nodeRepl.write("first"); const scheduled = true;',
      );
      expect(texts(first)).toEqual(['first']);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(
        texts(await run('nodeRepl.write("second"); const finished = true;')),
      ).toEqual(['second']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】実行中にカーネルが外部から SIGKILL された場合、例外で落ちずに status: 'crashed' の結果を返し、
  // 次の exec() で新しいカーネルを遅延起動（lazily）して回復すること（変数は失われる）。
  it(
    'returns a structured crash and lazily recovers without bindings',
    async () => {
      await run('const crashBinding = 1;');
      const pid = manager.getKernelPid()!;
      const pending = run(
        'await new Promise((resolve) => setTimeout(resolve, 60_000));',
      );
      setTimeout(() => process.kill(pid, 'SIGKILL'), 200);
      const crashed = await pending;
      expect(crashed.status).toBe('crashed');
      expect(manager.getKernelPid()).toBeNull();

      const recovered = await run('nodeRepl.write(typeof crashBinding);');
      expect(texts(recovered)).toEqual(['undefined']);
      expect(recovered.stats.pid).not.toBe(pid);
    },
    TEST_TIMEOUT,
  );

  // 【補足】cwd が消えていてカーネルを起動できない場合も、例外ではなく status: 'crashed' と
  // 「failed to start」メッセージの結果を返すこと（MCP クライアントにエラー内容を伝えるため）。
  it(
    'returns a structured startup crash if the working directory disappears',
    async () => {
      const volatileCwd = path.join(workDir, 'volatile-cwd');
      fs.mkdirSync(volatileCwd);
      await manager.dispose();
      manager = new NodeReplKernelManager({
        cwd: volatileCwd,
        homeDir: os.homedir(),
        tmpRootDir: path.join(workDir, 'separate-repl-tmp'),
        policy: NodeReplSecurityPolicy.default(),
        readableRoots: [volatileCwd],
      });
      fs.rmSync(volatileCwd, { recursive: true, force: true });

      const result = await run('1 + 1;');
      expect(result.status).toBe('crashed');
      expect(result.error?.message).toMatch(/failed to start/i);
      expect(manager.getKernelPid()).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 50));
    },
    TEST_TIMEOUT,
  );

  // 【補足】addModuleRoot() で追加したパッケージは、セルの realm ではなく Node 標準のローダーで普通のモジュールとして
  // 読み込まれること（nodeRepl は見えず、process は普通に見える ＝ 'undefined/object'）。
  it(
    "loads added packages through Node's native package loader",
    async () => {
      const root = path.join(workDir, 'node_modules');
      createEsmPackage(
        root,
        'plain-fixture',
        'export const authority = [typeof globalThis.nodeRepl, typeof process].join("/");',
      );
      await manager.addModuleRoot(root);
      const result = await run(
        'const fixture = await import("plain-fixture"); nodeRepl.write(fixture.authority);',
      );
      expect(texts(result)).toEqual(['undefined/object']);
    },
    TEST_TIMEOUT,
  );

  // 【補足】アイドル状態のカーネルは reset / dispose の終了要求に自分で応じて終了するので、シグナルで強制終了する
  // 必要がないこと。vi.spyOn で process.kill を監視（spy）し、本物の kill は呼びつつ、
  // 「対象がまだ生きている時にシグナルが送られた」記録が空であることを確認する（Mockito の spy に近い）。
  it.skipIf(process.platform === 'win32')(
    'lets an idle kernel exit on reset and disposal before any signal',
    async () => {
      await run('nodeRepl.write("up");');
      const realKill = process.kill.bind(process);
      const signalledRunningKernels: number[] = [];
      const kill = vi
        .spyOn(process, 'kill')
        .mockImplementation((pid, signal) => {
          try {
            realKill(Math.abs(pid), 0);
            signalledRunningKernels.push(pid);
          } catch {
            // The kernel had already exited.
            // （カーネルは既に終了していた）
          }
          return realKill(pid, signal);
        });
      try {
        await manager.reset();
        await run('nodeRepl.write("up");');
        await manager.dispose();
        expect(signalledRunningKernels).toEqual([]);
      } finally {
        kill.mockRestore();
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】一部のテストは skipIf で Windows を除外する。プロセスグループ（負の PID へのシグナル送信）や
  // SIGTERM の扱いが POSIX 固有のため。$name は .each の各ケースの name でテスト名に埋め込まれる。
  // 【補足】reset・dispose・置き換え（障壁のタイムアウト）のいずれでも、セルが起動した子孫プロセスまで
  // 止めること。カーネルは detached（独立したプロセスグループ）で起動されるため、グループ全体にシグナルを
  // 送れば孫プロセスも止められる。残ると、LLM が起動したサーバー等が裏で動き続けてしまう。
  it.skipIf(process.platform === 'win32').each([
    { name: 'reset', terminate: () => manager.reset() },
    { name: 'disposal', terminate: () => manager.dispose() },
    {
      name: 'a timed-out cancellation barrier',
      terminate: async () => {
        const outcome = await run(
          'await nodeRepl.signal.waitUntil(new Promise(() => {}));',
          2_000,
        );
        expect(outcome.status).toBe('timeout');
        expect(outcome.stats.kernelReplaced).toBe(true);
      },
    },
  ])(
    'stops processes the session started on $name',
    async ({ terminate }) => {
      const child = await startSessionProcess();
      try {
        await terminate();
        await expect(child.exitedWithin(10_000)).resolves.toBe(true);
      } finally {
        child.stop();
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】SIGTERM を無視する子孫プロセスも、猶予期間後に SIGKILL で確実に止めること。
  it.skipIf(process.platform === 'win32')(
    'kills a session process that ignores SIGTERM on reset',
    async () => {
      const child = await startSessionProcess(
        "process.on('SIGTERM', () => {});",
      );
      try {
        await manager.reset();
        await expect(child.exitedWithin(10_000)).resolves.toBe(true);
      } finally {
        child.stop();
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】逆に、SIGTERM を処理できるプロセスには、まず SIGTERM で後始末（ファイル書き込み）の機会を与えること
  // （いきなり SIGKILL しない）。マーカーファイルの内容で確認する。
  it.skipIf(process.platform === 'win32')(
    'lets a session process handle SIGTERM before it is killed on reset',
    async () => {
      const marker = path.join(workDir, 'sigterm-marker');
      const child = await startSessionProcess(
        `process.on('SIGTERM', () => { require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'flushed'); process.exit(0); });`,
      );
      try {
        await manager.reset();
        await expect(child.exitedWithin(10_000)).resolves.toBe(true);
        expect(fs.readFileSync(marker, 'utf8')).toBe('flushed');
      } finally {
        child.stop();
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】カーネル自身が猶予期間の後に自分で終了するケースでも、SIGTERM を無視する子孫プロセスを取り残さないこと。
  it.skipIf(process.platform === 'win32')(
    'kills a session process that ignores SIGTERM when the kernel exits on its own after the grace period',
    async () => {
      // Cleanup outlasts the 2500 ms grace period, so the group gets SIGTERM
      // while the kernel is still running. The kernel ignores it once shutdown
      // has started and exits when cleanup ends, during the 500 ms that follow.
      //
      // 日本語
      // 後始末（cleanup）が 2500ms の猶予期間より長くかかるので、カーネルがまだ動いている間に
      // プロセスグループへ SIGTERM が送られる。カーネルは終了処理を始めた後はそれを無視し、
      // 後始末が終わった時点（その後の 500ms の間）に自ら終了する。
      // 【補足】偽の cua の asyncDispose が 2750ms ビジーループすることでこの状況を作る。
      // それでも、SIGTERM を無視する子孫プロセスは最終的に SIGKILL で止められなければならない。
      createEsmPackage(
        path.join(workDir, 'node_modules'),
        'cua-slow-cleanup-fixture',
        `export const cua = { async [Symbol.asyncDispose]() {
          const until = Date.now() + 2750;
          while (Date.now() < until);
        } };`,
      );
      const child = await startSessionProcess(
        "process.on('SIGTERM', () => {});",
      );
      try {
        const install = await run(
          `globalThis.cua = (await import('cua-slow-cleanup-fixture')).cua;`,
        );
        expect(install.status).toBe('ok');
        const kernelPid = manager.getKernelPid()!;
        const realKill = process.kill.bind(process);
        const signalledRunningKernel: Array<[number, unknown]> = [];
        const kill = vi
          .spyOn(process, 'kill')
          .mockImplementation((pid, signal) => {
            try {
              realKill(kernelPid, 0);
              signalledRunningKernel.push([pid, signal]);
            } catch {
              // The kernel had already exited.
              // （カーネルは既に終了していた）
            }
            return realKill(pid, signal);
          });
        try {
          await manager.reset();
        } finally {
          kill.mockRestore();
        }
        // Without this the kernel could exit before any signal and the case
        // would pass without reaching the path it is named for.
        // （これがないと、シグナル送信前にカーネルが終了してしまい、テスト名が示す経路を通らないまま
        //   成功してしまう可能性がある。グループ（-kernelPid）への SIGTERM 送信が実際に起きたことを確認する）
        expect(signalledRunningKernel).toContainEqual([-kernelPid, 'SIGTERM']);
        await expect(child.exitedWithin(10_000)).resolves.toBe(true);
      } finally {
        child.stop();
      }
    },
    TEST_TIMEOUT,
  );

  // 【補足】dispose() は実行中のセルを cancelled で終わらせ、順番待ちの reset() を「disposed」で失敗させ、
  // カーネルプロセスとセッション用一時ディレクトリを消すこと。破棄後の exec() も「disposed」で拒否される。
  it(
    'disposes the process and temp directory and settles in-flight work',
    async () => {
      await run('nodeRepl.write("up");');
      const pid = manager.getKernelPid()!;
      const tmpDir = manager.getSessionTmpDir()!;
      const pending = run(
        'await new Promise((resolve) => setTimeout(resolve, 60_000));',
      );
      await new Promise((resolve) => setTimeout(resolve, 100));

      const queuedReset = manager.reset();
      const disposal = manager.dispose();

      expect((await pending).status).toBe('cancelled');
      await expect(queuedReset).rejects.toThrow(/disposed/);
      await disposal;
      expect(() => process.kill(pid, 0)).toThrow();
      expect(fs.existsSync(tmpDir)).toBe(false);
      await expect(run('1;')).rejects.toThrow(/disposed/);
    },
    TEST_TIMEOUT,
  );

  // 【補足】カーネル起動中（cold start）にキャンセルされた場合、セルは実行せず（出力なし）cancelled を返すが、
  // 起動したカーネルは捨てずに残し、次のセルで再利用すること（無駄な再起動を避ける）。
  it(
    'retains a cold kernel if cancellation lands during startup',
    async () => {
      const controller = new AbortController();
      const pending = manager.exec({
        code: 'nodeRepl.write("must-not-run");',
        timeoutMs: EXEC_TIMEOUT,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 20);
      const cancelled = await pending;
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.events).toEqual([]);
      expect(cancelled.stats.kernelReplaced).toBe(false);
      const pid = manager.getKernelPid();
      expect(pid).not.toBeNull();
      const alive = await run('nodeRepl.write("alive");');
      expect(texts(alive)).toEqual(['alive']);
      expect(alive.stats.pid).toBe(pid);
    },
    TEST_TIMEOUT,
  );

  // 【補足】1. setTimeout の上限（2^31-1 ms）を超えるタイムアウト値でも即座にタイムアウトせず、
  //    上限に丸めて（clamp）正しく動くこと（Node ではオーバーフローすると 1ms 扱いになってしまう）。
  // 2. 同時に呼ばれた exec() は並列ではなく呼び出し順に 1 つずつ実行される（直列化）ので、
  //    order は a → ab → abc と積み上がる。
  it(
    'clamps oversized timeouts and serializes concurrent calls',
    async () => {
      const largeTimeout = manager.exec({
        code: 'let order = "a"; nodeRepl.write(order);',
        timeoutMs: 2 ** 31 + 1000,
      });
      const second = run('nodeRepl.write(order += "b");');
      const third = run('nodeRepl.write(order += "c");');
      const [firstResult, secondResult, thirdResult] = await Promise.all([
        largeTimeout,
        second,
        third,
      ]);
      expect(texts(firstResult)).toEqual(['a']);
      expect(texts(secondResult)).toEqual(['ab']);
      expect(texts(thirdResult)).toEqual(['abc']);
    },
    TEST_TIMEOUT,
  );
});
