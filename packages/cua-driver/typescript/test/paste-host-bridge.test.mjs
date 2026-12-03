import assert from 'node:assert/strict';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

// 【補足】このファイルの役割: パッケージルート src/index.ts が行う「モンキーパッチ」を検証するユニットテスト。
//   - paste / callTool("paste") を macOS メインランループのポンプ（pumpMainRunLoop を 10ms ごとに呼ぶタイマー）を
//     回しながら実行するラッパー（中断シグナル AbortSignal の扱い、タイマーの後片付け）。
//   - CuaDriver の各ファクトリーが UI ホスト利用可能フラグを一時的に立て、ポンプの参照を借りて返す処理
//     （withUiHost、src/native/node-runtime.ts の retainMainRunLoop の参照カウント）。
// 本物の Rust ライブラリは使わず、ビルド済みの dist/index.js と dist/native/node-runtime.js だけを一時ディレクトリへ
// コピーし、その依存先（native-assets.js, runtime.cjs, native/cua_driver_sdk.js）を JS のフェイクに置き換える。
// これにより「呼ばれた回数」「ポンプ回数」「タイマー数」を観測できる。macOS 以外でも実行可能。

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
// 【補足】ESM から CommonJS の require() を得る。フェイク runtime.cjs の状態（pumps 回数）を読むのに使う。
// ラッパー側も同じ runtime.cjs を require するので、Node のモジュールキャッシュにより同じオブジェクトを共有する。
const require = createRequire(import.meta.url);

// 【補足】テストごとに新しい一時ディレクトリへ SDK のコピーとフェイク依存を組み立て、import して返す。
// t.after() で一時ディレクトリを削除する。ディレクトリが毎回別なので import キャッシュも分かれ、
// モジュールレベルの状態（参照カウントやタイマー）がテスト間で混ざらない。
// フェイクの役割:
//   - native-assets.js: ネイティブ資産のパス解決を、同じディレクトリの runtime.cjs を指すように差し替え。
//   - runtime.cjs: Node アドオンの代わり。pumpMainRunLoop() は回数を数え、メインスレッド以外では本物同様に例外。
//   - native/cua_driver_sdk.js: UniFFI 生成コードの代わり。呼び出しを state.calls に記録し、
//     state.operation（差し替え可能）の結果を返す。nativeUsers はネイティブ側でポンプを必要とする利用者数の模擬。
async function fixture(t) {
  const directory = mkdtempSync(
    path.join(os.tmpdir(), 'cua-paste-host-bridge-'),
  );
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(path.join(directory, 'native'));
  writeFileSync(path.join(directory, 'package.json'), '{"type":"module"}');
  // Exercise the shipped wrappers unchanged, replacing only native dependencies.
  // 出荷されるラッパーは無改変のまま動かし、ネイティブ依存だけを置き換える。
  for (const name of ['index.js', 'native/node-runtime.js']) {
    copyFileSync(path.join(dist, name), path.join(directory, name));
  }
  writeFileSync(
    path.join(directory, 'native-assets.js'),
    `
    import { fileURLToPath } from 'node:url';
    export const resolveCuaSdkRuntimePath = () => fileURLToPath(new URL('./runtime.cjs', import.meta.url));
    export const resolveCuaSdkLibraryPath = () => 'unused-native-library';
  `,
  );
  writeFileSync(
    path.join(directory, 'runtime.cjs'),
    `
    const { isMainThread } = require('node:worker_threads');
    exports.state = { pumps: 0 };
    exports.UniffiNativeModule = {};
    exports.pumpMainRunLoop = () => {
      if (!isMainThread) throw new Error('macOS paste requires the Node main thread');
      exports.state.pumps++;
    };
  `,
  );
  writeFileSync(
    path.join(directory, 'native/cua_driver_sdk.js'),
    `
    export const state = {
      calls: [],
      nativeUsers: 0,
      hostAvailable: false,
      operation: () => Promise.resolve('completed'),
      construct: () => { state.nativeUsers++; return new CuaDriver(); },
      setHost: (available) => {
        const previous = state.hostAvailable;
        state.hostAvailable = available;
        return previous;
      },
    };
    export const nativeUiNeedsPump = () => state.nativeUsers > 0;
    export const setNativeUiHostAvailable = (available) => state.setHost(available);
    function construct(method, args) {
      state.calls.push({ method, args, hostAvailable: state.hostAvailable });
      return state.construct();
    }
    function dispatch(receiver, method, args) {
      state.calls.push({ receiver, method, args });
      return state.operation();
    }
    export class CuaDriver {
      static createWithClientKind(...args) { return construct('create', args); }
      static createConfiguredWithClientKind(...args) { return construct('configured', args); }
      static createConfiguredWithAuthorizationHostAndClientKind(...args) { return construct('authorization', args); }
      static createConfiguredWithActivityObserverAndClientKind(...args) { return construct('observer', args); }
      static createConfiguredWithHostIntegrationsAndClientKind(...args) { return construct('integrations', args); }
      paste(...args) { return dispatch(this, 'paste', args); }
      callTool(...args) { return dispatch(this, 'callTool', args); }
    }
    export class CuaDriverSession {
      paste(...args) { return dispatch(this, 'paste', args); }
      callTool(...args) { return dispatch(this, 'callTool', args); }
    }
    export const SdkClientKind = { Typescript: 1 };
  `,
  );
  writeFileSync(
    path.join(directory, 'native/index.js'),
    `
    export * from './cua_driver_sdk.js';
    import * as cua_driver_sdk from './cua_driver_sdk.js';
    export default { cua_driver_sdk };
  `,
  );
  const sdk = await import(pathToFileURL(path.join(directory, 'index.js')));
  return {
    directory,
    sdk,
    native: require(path.join(directory, 'runtime.cjs')),
  };
}

// 【補足】globalThis.setInterval / clearInterval をフェイクに差し替え、作られたタイマーを Map で追跡する。
// 実際には時間経過で発火しないので、テストが entry.callback() を手動で呼んで「1 回分のタイマー発火」を再現する。
// unref() の呼び出し回数も記録する（unref されたタイマーは Node の終了を妨げない）。
// clearInterval で未登録のハンドルを消そうとしたら assert で失敗させ、二重解除を検出する。
// t.after() で元の関数に戻す。
function trackTimers(t) {
  const setInterval = globalThis.setInterval;
  const clearInterval = globalThis.clearInterval;
  const timers = new Map();
  globalThis.setInterval = (callback, delay) => {
    const entry = { callback, delay, unrefs: 0 };
    const handle = {
      unref() {
        entry.unrefs++;
        return handle;
      },
    };
    timers.set(handle, entry);
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    assert.equal(timers.delete(handle), true);
  };
  t.after(() => {
    globalThis.setInterval = setInterval;
    globalThis.clearInterval = clearInterval;
  });
  return timers;
}

// 【補足】CuaDriver / CuaDriverSession × paste / callTool('paste') の 4 通りに同じテストを生成する
// （ループ内で test() を呼ぶと、組み合わせごとに別名のテストが登録される。パラメータ化テストの代わり）。
for (const className of ['CuaDriver', 'CuaDriverSession']) {
  for (const method of ['paste', 'callTool']) {
    const input = { pid: 123, windowId: 456, text: 'test', format: 1 };
    // 【補足】paste は入力オブジェクト 1 つ、callTool は (ツール名, 引数 JSON 文字列) を渡す。
    const nativeArgs = method === 'paste' ? [input] : ['paste', '{}'];
    const invoke = (receiver, options) =>
      receiver[method](...nativeArgs, options);

    // 【補足】呼び出し前に既に中断済みの signal を渡すと、ネイティブ呼び出しもポンプも一切行わず、
    // 中断理由（reason）そのもので reject されること。
    test(`${className}.${method} rejects preabort before native dispatch or pumping`, async (t) => {
      const { sdk, native } = await fixture(t);
      const reason = new Error('already aborted');
      await assert.rejects(
        invoke(new sdk[className](), { signal: AbortSignal.abort(reason) }),
        (error) => error === reason,
      );
      assert.equal(sdk.state.calls.length, 0);
      assert.equal(native.state.pumps, 0);
    });

    // 【補足】実行中に中断されたケースの最重要テスト。手順:
    //   1. ネイティブ処理を「finish を呼ぶまで終わらない Promise」にしておく。
    //   2. 呼び出し直後: ネイティブ呼び出しが 1 回（signal は渡さず nativeArgs のみ）、同期ポンプ 1 回、
    //      10ms 間隔のタイマーが 1 個できている。
    //   3. abort() しても、ネイティブ処理（クリップボードの後片付け）が終わるまでは結果が確定しない（settled=false）。
    //      その間もタイマー発火でポンプが続く（pumps=2）。
    //   4. ネイティブ処理が完了すると、結果ではなく中断理由で終わり、タイマーが解除される。
    // 中断と同時にポンプを止めると、macOS ではクリップボード復元が完了せず利用者のクリップボードが壊れたままになるため。
    test(`${className}.${method} keeps pumping until cleanup after cancellation`, async (t) => {
      const { sdk, native } = await fixture(t);
      const timers = trackTimers(t);
      let finish;
      sdk.state.operation = () =>
        new Promise((resolve) => {
          finish = resolve;
        });
      const receiver = new sdk[className]();
      const controller = new AbortController();
      let settled = false;
      const completion = invoke(receiver, { signal: controller.signal }).then(
        (result) => {
          settled = true;
          return result;
        },
        (error) => {
          settled = true;
          return error;
        },
      );
      assert.equal(sdk.state.calls.length, 1);
      assert.equal(sdk.state.calls[0].receiver, receiver);
      assert.deepEqual(sdk.state.calls[0].args, nativeArgs);
      assert.equal(native.state.pumps, 1);
      assert.equal(timers.size, 1);
      const timer = [...timers.values()][0];
      assert.equal(timer.delay, 10);
      const reason = new Error('cancelled during cleanup');
      controller.abort(reason);
      // 【補足】マイクロタスクを 1 回進め、もし中断で即 reject される実装なら settled が true になる機会を与える。
      await Promise.resolve();
      assert.equal(settled, false);
      timer.callback();
      assert.equal(native.state.pumps, 2);
      assert.equal(timers.size, 1);
      finish('clipboard cleanup completed');
      assert.equal(await completion, reason);
      assert.equal(timers.size, 0);
      assert.equal(sdk.state.calls.length, 1);
    });

    // 【補足】成功・同期例外（throw）・非同期失敗（reject）のどの終わり方でも、タイマーが残らず解除されること
    // （try/finally での後片付け漏れによるタイマーリーク＝プロセスが CPU を使い続ける問題の防止）。
    test(`${className}.${method} clears the pump after success or native failure`, async (t) => {
      const { sdk } = await fixture(t);
      const timers = trackTimers(t);
      const receiver = new sdk[className]();
      for (const mode of ['success', 'throw', 'reject']) {
        const failure = new Error(mode);
        sdk.state.operation = () => {
          if (mode === 'throw') throw failure;
          return mode === 'reject'
            ? Promise.reject(failure)
            : Promise.resolve('done');
        };
        if (mode === 'success') assert.equal(await invoke(receiver), 'done');
        else
          await assert.rejects(invoke(receiver), (error) => error === failure);
        assert.equal(timers.size, 0);
      }
      assert.equal(sdk.state.calls.length, 3);
    });
  }

  // 【補足】paste 以外のツール（health_report）は特別扱いせず、options（signal 含む）をそのままネイティブへ渡し、
  // ポンプもしないこと。
  test(`${className}.callTool preserves other tools' cancellation and skips pumping`, async (t) => {
    const { sdk, native } = await fixture(t);
    const options = { signal: new AbortController().signal };
    assert.equal(
      await new sdk[className]().callTool('health_report', '{}', options),
      'completed',
    );
    assert.deepEqual(sdk.state.calls[0].args, ['health_report', '{}', options]);
    assert.equal(native.state.pumps, 0);
  });
}

// 【補足】default エクスポート経由（`sdk.default.cua_driver_sdk.CuaDriver`）でも、パッチ済みの同じクラスが
// 見えること。プロトタイプを直接書き換える方式なので、どの経路で取得しても同一クラスになる。
test('root default exports use the same wrapped driver and session', async (t) => {
  const { sdk } = await fixture(t);
  assert.equal(sdk.default.cua_driver_sdk.CuaDriver, sdk.CuaDriver);
  assert.equal(
    sdk.default.cua_driver_sdk.CuaDriverSession,
    sdk.CuaDriverSession,
  );
});

// 【補足】5 種類のファクトリー（公開名, フェイク側で記録される名前, 引数）それぞれについて:
//   1. 生成関数が「引数 + SdkClientKind.Typescript」で呼ばれ、その瞬間は hostAvailable=true だったこと。
//   2. 生成後はフラグが元（false）に戻ること。
//   3. unref 済みのタイマーが 1 個残り、ネイティブ利用者（nativeUsers）がいる間はタイマー発火後も残り続け、
//      0 になった後の発火で解除されること（ネイティブ UI の「リース」が終わるまでポンプを続ける）。
for (const [factory, method, args] of [
  ['create', 'create', [{}]],
  ['createConfigured', 'configured', [{}]],
  [
    'createConfiguredWithAuthorizationHost',
    'authorization',
    [{}, { host: true }],
  ],
  [
    'createConfiguredWithActivityObserver',
    'observer',
    [{}, { observer: true }],
  ],
  [
    'createConfiguredWithHostIntegrations',
    'integrations',
    [{}, { host: true }, { observer: true }],
  ],
]) {
  test(`${factory} keeps one unref pump until the native UI lease ends`, async (t) => {
    const { sdk } = await fixture(t);
    const timers = trackTimers(t);
    sdk.CuaDriver[factory](...args);
    assert.deepEqual(sdk.state.calls, [
      {
        method,
        args: [...args, sdk.SdkClientKind.Typescript],
        hostAvailable: true,
      },
    ]);
    assert.equal(sdk.state.hostAvailable, false);
    assert.equal(timers.size, 1);
    const timer = [...timers.values()][0];
    assert.equal(timer.unrefs, 1);
    timer.callback();
    assert.equal(timers.size, 1);
    sdk.state.nativeUsers = 0;
    timer.callback();
    assert.equal(timers.size, 0);
  });
}

// 【補足】ドライバーを 2 個作ってもタイマーは 1 個だけ（共有）。利用者が 1 人減っても止まらず、
// 0 人になって初めて解除される。解除後に新しく作れば、タイマーが作り直されること。
test('multiple native owners share the pump and can recreate it after teardown', async (t) => {
  const { sdk } = await fixture(t);
  const timers = trackTimers(t);
  sdk.CuaDriver.createConfigured({});
  sdk.CuaDriver.createConfigured({});
  assert.equal(timers.size, 1);
  const timer = [...timers.values()][0];
  sdk.state.nativeUsers--;
  timer.callback();
  assert.equal(timers.size, 1);
  sdk.state.nativeUsers--;
  timer.callback();
  assert.equal(timers.size, 0);
  sdk.CuaDriver.createConfigured({});
  assert.equal(timers.size, 1);
  sdk.state.nativeUsers = 0;
  [...timers.values()][0].callback();
  assert.equal(timers.size, 0);
});

// 【補足】生成関数が例外を投げた場合:
//   - 他に利用者がいなければ、一時的に借りたポンプは即解除され（timers=0）、フラグも false に戻る。
//   - 別の利用者（nativeUsers=1）がいるときは、失敗しても既存のタイマーを止めない。
test('constructor failure releases its temporary lease without stopping another owner', async (t) => {
  const { sdk } = await fixture(t);
  const timers = trackTimers(t);
  const failure = new Error('constructor failed');
  sdk.state.construct = () => {
    throw failure;
  };
  assert.throws(
    () => sdk.CuaDriver.createConfigured({}),
    (error) => error === failure,
  );
  assert.equal(timers.size, 0);
  assert.equal(sdk.state.hostAvailable, false);
  sdk.state.nativeUsers = 1;
  assert.throws(
    () => sdk.CuaDriver.createConfigured({}),
    (error) => error === failure,
  );
  assert.equal(timers.size, 1);
  assert.equal(sdk.state.hostAvailable, false);
  sdk.state.nativeUsers = 0;
  [...timers.values()][0].callback();
  assert.equal(timers.size, 0);
});

// 【補足】生成処理の中で別のドライバーを生成する（入れ子）ケース。内側の生成が終わっても、外側の生成中は
// hostAvailable が true のまま（内側は「以前の値 = true」を復元する）で、外側が終わって初めて false に戻ること。
// フラグを単純に false に戻す実装だと、外側の生成の途中で UI ホストが無効になってしまう。
test('nested constructors restore their enclosing trusted UI host scope', async (t) => {
  const { sdk } = await fixture(t);
  const timers = trackTimers(t);
  let depth = 0;
  sdk.state.construct = () => {
    assert.equal(sdk.state.hostAvailable, true);
    if (depth++ === 0) {
      sdk.CuaDriver.createConfigured({ nested: true });
      assert.equal(sdk.state.hostAvailable, true);
    }
    sdk.state.nativeUsers++;
    return new sdk.CuaDriver();
  };
  sdk.CuaDriver.createConfigured({});
  assert.equal(sdk.state.hostAvailable, false);
  assert.equal(timers.size, 1);
  sdk.state.nativeUsers = 0;
  [...timers.values()][0].callback();
  assert.equal(timers.size, 0);
});

// 【補足】フラグ設定関数（setNativeUiHostAvailable）自体が例外を投げる場合:
//   1. 立てる時点で失敗 → 生成関数は呼ばれず（calls=0）、ポンプも解除される。
//   2. 生成後に元へ戻す時点で失敗 → 例外は呼び出し元へ伝わるが、入れ子の finally によりポンプの参照解放は行われる
//      （nativeUsers が 0 になれば次の発火でタイマーが消える）。
test('host setter failures still release the temporary pump', async (t) => {
  const { sdk } = await fixture(t);
  const timers = trackTimers(t);
  const failure = new Error('host setter failed');
  sdk.state.setHost = () => {
    throw failure;
  };
  assert.throws(
    () => sdk.CuaDriver.createConfigured({}),
    (error) => error === failure,
  );
  assert.equal(sdk.state.calls.length, 0);
  assert.equal(timers.size, 0);
  sdk.state.setHost = (available) => {
    const previous = sdk.state.hostAvailable;
    sdk.state.hostAvailable = available;
    if (!available) throw failure;
    return previous;
  };
  assert.throws(
    () => sdk.CuaDriver.createConfigured({}),
    (error) => error === failure,
  );
  assert.equal(sdk.state.hostAvailable, false);
  sdk.state.nativeUsers = 0;
  [...timers.values()][0].callback();
  assert.equal(timers.size, 0);
});

// 【補足】ネイティブ利用者がいる状態で paste を 2 件同時に実行しても、タイマーは 1 個を共有する。
// ネイティブ利用者が 0 になっても、実行中の paste が残っている間はタイマーが残り、最後の paste が終わると解除される。
test('concurrent paste cleanup shares a temporary pump with the native owner', async (t) => {
  const { sdk } = await fixture(t);
  const timers = trackTimers(t);
  sdk.CuaDriver.createConfigured({});
  const pending = [];
  sdk.state.operation = () => new Promise((resolve) => pending.push(resolve));
  const first = new sdk.CuaDriver().paste({});
  const second = new sdk.CuaDriverSession().paste({});
  assert.equal(timers.size, 1);
  sdk.state.nativeUsers = 0;
  pending[0]('first');
  assert.equal(await first, 'first');
  assert.equal(timers.size, 1);
  pending[1]('second');
  assert.equal(await second, 'second');
  assert.equal(timers.size, 0);
});

// 【補足】Worker スレッド（node:worker_threads）から SDK を使った場合。macOS の UI 操作はメインスレッド必須なので、
// フェイク runtime.cjs の pumpMainRunLoop が「requires the Node main thread」で例外を投げる。このとき
// paste / callTool('paste') / createConfigured のすべてが、ネイティブ呼び出しやタイマー作成の前に失敗することを、
// Worker 内で動くスクリプト（文字列）で検証し、成功したら親へメッセージを送る。
// 最初の同期ポンプで例外にすることで、ネイティブ処理を中途半端に始めてしまうのを防ぐ設計。
test(
  'a native main-thread refusal prevents Worker paste dispatch and timer creation',
  { timeout: 10_000 },
  async (t) => {
    const { directory } = await fixture(t);
    const workerPath = path.join(directory, 'worker.mjs');
    writeFileSync(
      workerPath,
      `
    import assert from 'node:assert/strict';
    import { parentPort } from 'node:worker_threads';
    import * as sdk from './index.js';
    let timers = 0;
    globalThis.setInterval = () => { timers++; };
    for (const Class of [sdk.CuaDriver, sdk.CuaDriverSession]) {
      const receiver = new Class();
      await assert.rejects(receiver.paste({}), /requires the Node main thread/);
      await assert.rejects(receiver.callTool('paste', '{}'), /requires the Node main thread/);
    }
    assert.throws(() => sdk.CuaDriver.createConfigured({}), /requires the Node main thread/);
    assert.equal(sdk.state.calls.length, 0);
    assert.equal(timers, 0);
    parentPort.postMessage('refused before dispatch');
  `,
    );
    const worker = new Worker(pathToFileURL(workerPath));
    t.after(() => worker.terminate());
    assert.equal(
      await new Promise((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.once(
          'exit',
          (code) => code && reject(new Error(`worker exited ${code}`)),
        );
      }),
      'refused before dispatch',
    );
  },
);
