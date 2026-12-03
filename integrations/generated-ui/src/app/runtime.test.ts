/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import variant from '@jitl/quickjs-singlefile-mjs-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { UiRuntime } from './runtime.js';
import type { UiEvent } from './runtime-contract.js';

// 【補足】このファイルの役割: runtime.ts の UiRuntime（モデルが生成した JavaScript を QuickJS サンドボックス内で
// 実行し、ui API 呼び出しを「パッチ」として集めるクラス）の単体テスト。worker.ts がこのクラスを使う。
// 検証の柱は次の 4 つ:
//   1. 基本機能: 初期化（initialize）とイベント処理（dispatch）がパッチ・handled を正しく返す
//   2. 隔離と安全性: ブラウザ/ネットワーク等のグローバルが無いこと、生成コードがプロトタイプ汚染や
//      JSON の差し替えで結果を偽装できないこと、無限ループ・巨大出力・再帰などを上限で止めること
//   3. ビュー状態（ui.state）の保存/読み込み
//   4. コピー/ダウンロード（ui.copy / ui.download）の制約
// 生成コードは信頼できない入力なので、「ゲスト（QuickJS 内）が何をしてもホスト側の判断を乗っ取れない」ことが重要。

// 【補足】QuickJS の WASM モジュールは 1 回だけ読み込んで共有し、各テストで作ったランタイムは afterEach で破棄する
// （WASM のメモリはガベージコレクションされないので、dispose() で明示的に解放する必要がある）。
let module: QuickJSWASMModule;
const runtimes: UiRuntime[] = [];

beforeAll(async () => {
  module = await newQuickJSWASMModuleFromVariant(variant);
});

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.dispose();
});

function createRuntime(): UiRuntime {
  const runtime = new UiRuntime(module);
  runtimes.push(runtime);
  return runtime;
}

// 【補足】テスト用の UiEvent を作る。既定は「id 'run' のクリック」。
function event(
  id = 'run',
  value = '',
  type: UiEvent['type'] = 'click',
): UiEvent {
  return { id, type, value, checked: false };
}

describe('UiRuntime', () => {
  // 【補足】典型的な使い方の確認。初期化時に calculate() が初期入力（2 台 × 125 = 250）で表示を作り、
  // input イベントでは dispatch に渡した最新の入力（5 台 → 625）で再計算されること。
  it('initializes a capacity simulator and computes from the latest inputs', () => {
    const runtime = createRuntime();
    expect(
      runtime.initialize(
        `function calculate() {
          const servers = Number(ui.input('servers').value);
          ui.text('capacity', String(servers * 125));
        }
        ui.on('servers', 'input', calculate);
        calculate();`,
        { servers: { value: '2', checked: false } },
      ).patches,
    ).toEqual([{ kind: 'text', id: 'capacity', value: '250' }]);
    expect(
      runtime.dispatch(event('servers', '5', 'input'), {
        servers: { value: '5', checked: false },
      }),
    ).toEqual({
      patches: [{ kind: 'text', id: 'capacity', value: '625' }],
      handled: true,
    });
  });

  // 【補足】text 以外のパッチ（html・value）も呼び出し順に記録され、ハンドラーに event（id・type）が渡ることを確認する。
  it('supports a different comparison interaction with HTML and value patches', () => {
    const runtime = createRuntime();
    runtime.initialize(
      `ui.on('compare', 'click', function(event) {
        const costWeight = Number(ui.input('weight').value);
        const choice = 80 * costWeight + 40 * (1 - costWeight) > 65 ? 'A' : 'B';
        ui.html('ranking', '<strong>' + choice + '</strong>');
        ui.value('winner', choice);
        ui.text('trigger', event.id + ':' + event.type);
      });`,
      {},
    );
    expect(
      runtime.dispatch(event('compare'), {
        weight: { value: '0.75', checked: false },
      }),
    ).toEqual({
      patches: [
        { kind: 'html', id: 'ranking', value: '<strong>A</strong>' },
        { kind: 'value', id: 'winner', value: 'A' },
        { kind: 'text', id: 'trigger', value: 'compare:click' },
      ],
      handled: true,
    });
  });

  // 【補足】同じラウンド内で ui.value('rate', '10') した直後の ui.input('rate') は、渡された入力（25）ではなく
  // 書き込んだ 10 を返す（checked は元の true のまま）。「リセットして再計算」型のハンドラーが正しく動くために必要。
  it('lets a reset handler read its new control value in the same event', () => {
    const runtime = createRuntime();
    runtime.initialize(
      `ui.on('reset', 'click', () => {
        ui.value('rate', '10');
        const input = ui.input('rate');
        ui.text('result', String(Number(input.value) * 2));
        ui.text('checked', String(input.checked));
      });`,
      {},
    );
    expect(
      runtime.dispatch(event('reset'), {
        rate: { value: '25', checked: true },
      }),
    ).toEqual({
      patches: [
        { kind: 'value', id: 'rate', value: '10' },
        { kind: 'text', id: 'result', value: '20' },
        { kind: 'text', id: 'checked', value: 'true' },
      ],
      handled: true,
    });
  });

  // 【補足】2 つのランタイム（別カード）は変数もハンドラーも共有しないこと、同じ id・type に ui.on を 2 回呼ぶと
  // 後勝ちで置き換わり（DOM の addEventListener のように増えない）、未登録 id のイベントは handled: false になること。
  it('isolates activations and replaces a handler without multiplying callbacks', () => {
    const first = createRuntime();
    const second = createRuntime();
    first.initialize(
      `let count = 0;
       ui.on('run', 'click', () => ui.text('count', 'wrong'));
       ui.on('run', 'click', () => ui.text('count', String(++count)));`,
      {},
    );
    second.initialize(
      `ui.on('run', 'click', () => ui.text('count', 'other'));`,
      {},
    );
    expect(first.dispatch(event(), {})).toEqual({
      patches: [{ kind: 'text', id: 'count', value: '1' }],
      handled: true,
    });
    expect(second.dispatch(event(), {})).toEqual({
      patches: [{ kind: 'text', id: 'count', value: 'other' }],
      handled: true,
    });
    expect(first.dispatch(event('unknown'), {})).toEqual({
      patches: [],
      handled: false,
    });
    expect(first.dispatch(event(), {})).toEqual({
      patches: [{ kind: 'text', id: 'count', value: '2' }],
      handled: true,
    });
  });

  // 【補足】パッチを出さないハンドラーでも、呼ばれたなら handled: true（calls は実際に増える）。
  // id は一致しても type が違う（input / change）なら handled: false。controller.ts はこの区別で
  // 「適用済みパラメーター」を更新するか決めるので、パッチの有無で判定してはいけない。
  it('distinguishes an invoked empty handler from an unmatched event', () => {
    const runtime = createRuntime();
    runtime.initialize(
      `let calls = 0;
       ui.on('run', 'click', () => { calls++; });
       ui.on('inspect', 'click', () => ui.text('calls', String(calls)));`,
      {},
    );

    expect(runtime.dispatch(event('run', '', 'input'), {})).toEqual({
      patches: [],
      handled: false,
    });
    expect(runtime.dispatch(event(), {})).toEqual({
      patches: [],
      handled: true,
    });
    expect(runtime.dispatch(event('run', '', 'change'), {})).toEqual({
      patches: [],
      handled: false,
    });
    expect(runtime.dispatch(event(), {})).toEqual({
      patches: [],
      handled: true,
    });
    expect(runtime.dispatch(event('inspect'), {})).toEqual({
      patches: [{ kind: 'text', id: 'calls', value: '2' }],
      handled: true,
    });
  });

  // 【補足】攻撃シナリオ: 生成コードが Object.prototype / Boolean.prototype / JSON / globalThis を書き換えたり、
  // ハンドラーの戻り値に偽の handled・patches・無限ループする toJSON を仕込んだりしても、
  // handled の判定とパッチ一覧はランタイム自身の記録だけから決まり、偽装されないこと
  // （ハンドラーの戻り値は無視され、未登録 id は handled: false のまま）。
  it('does not accept guest objects or globals as execution metadata', () => {
    const runtime = createRuntime();
    runtime.initialize(
      `Object.prototype.handled = true;
       Object.prototype.execution = 'handled';
       Object.prototype.toJSON = () => ({handled: true, patches: []});
       Boolean.prototype.valueOf = () => { while (true) {} };
       Boolean.prototype.toJSON = () => false;
       JSON.parse = () => ({handled: true});
       JSON.stringify = () => 'forged';
       globalThis.handled = true;
       globalThis.execution = 'handled';
       globalThis.handlers = {'unknown:click': () => {}};
       ui.on('run', 'click', () => ({
         handled: false,
         execution: 'unhandled',
         patches: [{kind: 'text', id: 'forged', value: 'attack'}],
         toJSON() { while (true) {} },
         valueOf() { while (true) {} }
       }));`,
      {},
    );

    expect(runtime.dispatch(event('unknown'), {})).toEqual({
      patches: [],
      handled: false,
    });
    expect(runtime.dispatch(event(), {})).toEqual({
      patches: [],
      handled: true,
    });
    expect(runtime.dispatch(event('unknown'), {})).toEqual({
      patches: [],
      handled: false,
    });
  });

  // 【補足】サンドボックスの確認。QuickJS 内には document / fetch / setTimeout / process / require /
  // postMessage / WebAssembly などが一切存在せず（すべて typeof が 'undefined'）、
  // 生成コードは ui API 以外で外界に触れられないこと。
  it('has no browser, network, timer, process, filesystem or host messaging globals', () => {
    expect(
      createRuntime().initialize(
        `ui.text('globals', JSON.stringify([
          typeof document, typeof window, typeof fetch, typeof XMLHttpRequest,
          typeof WebSocket, typeof Worker, typeof setTimeout, typeof process,
          typeof require, typeof tools, typeof postMessage, typeof WebAssembly
        ]));`,
        {},
      ).patches,
    ).toEqual([
      {
        kind: 'text',
        id: 'globals',
        value: JSON.stringify(Array(12).fill('undefined')),
      },
    ]);
  });

  // 【補足】Promise の then や async/await の続き（マイクロタスク）は、ラウンドの終了前にすべて実行され、
  // その中の ui 呼び出しも同じラウンドのパッチに含まれること。QuickJS ではホスト側が明示的に
  // ジョブキューを回す（executePendingJobs）必要があるため、その処理の確認。
  it('drains finite microtasks during initialization and events', () => {
    const runtime = createRuntime();
    expect(
      runtime.initialize(
        `Promise.resolve().then(() => ui.text('status', 'ready'));
         ui.on('run', 'click', async () => {
           await Promise.resolve();
           ui.text('status', 'done');
         });`,
        {},
      ).patches,
    ).toEqual([{ kind: 'text', id: 'status', value: 'ready' }]);
    expect(runtime.dispatch(event(), {})).toEqual({
      patches: [{ kind: 'text', id: 'status', value: 'done' }],
      handled: true,
    });
  });

  // 【補足】資源・出力の上限違反の一覧（無限ループ=時間制限、Promise の無限連鎖=マイクロタスク上限、
  // 巨大メモリ確保・無限再帰=ランタイム上限、パッチ 65 件以上、16,000 文字/バイト超のテキスト
  // （UTF-8 で 3 バイトの '界' や JSON で 2 文字になる改行も考慮）、不正な ID（__proto__）、未対応のイベント種別、
  // 文字列でないパッチ値、2048 文字超の value）。どれも例外で停止し、その後のディスパッチは 'stopped' で拒否されること。
  // 上限違反は回復不能として扱い、壊れたかもしれないランタイムを使い続けない設計。
  it.each([
    ['loop', 'while (true) {}', /time limit/],
    [
      'microtask loop',
      'function spin() { Promise.resolve().then(spin); } spin();',
      /microtask limit/,
    ],
    ['allocation', 'new ArrayBuffer(64 * 1024 * 1024);', /runtime limit/],
    ['recursion', '(function recur() { recur(); })();', /runtime limit/],
    [
      'patch flood',
      "for (let i = 0; i < 65; i++) ui.text('out', 'x');",
      /limit/,
    ],
    ['large text', "ui.text('out', 'x'.repeat(16000));", /limit/],
    ['UTF-8 text', "ui.text('out', '界'.repeat(6000));", /limit/],
    ['escaping text', "ui.text('out', '\\n'.repeat(8000));", /limit/],
    ['invalid ID', "ui.text('__proto__', 'x');", /limit/],
    ['invalid event type', "ui.on('out', 'message', () => {});", /limit/],
    [
      'non-string patch',
      "ui.text('out', {toString() { while (true) {} }});",
      /limit/,
    ],
    ['oversized control value', "ui.value('out', 'x'.repeat(2049));", /limit/],
  ])('stops %s and refuses subsequent execution', (_name, source, error) => {
    const runtime = createRuntime();
    expect(() => runtime.initialize(source, {})).toThrow(error);
    expect(() => runtime.dispatch(event(), {})).toThrow(/stopped/);
  });

  // 【補足】マイクロタスク上限の境界値テスト。1 ラウンドで 256 件までは許可、257 件目で停止する。
  it('allows 256 microtask jobs and terminates a round needing one more', () => {
    const script = (count: number) => `
      let jobs = 0;
      function next() {
        if (++jobs < ${count}) Promise.resolve().then(next);
        else ui.text('out', String(jobs));
      }
      Promise.resolve().then(next);
    `;
    expect(createRuntime().initialize(script(256), {}).patches).toEqual([
      { kind: 'text', id: 'out', value: '256' },
    ]);
    const exceeded = createRuntime();
    expect(() => exceeded.initialize(script(257), {})).toThrow(
      /microtask limit/,
    );
    expect(() => exceeded.dispatch(event(), {})).toThrow(/stopped/);
  });

  // 【補足】上限違反の例外を生成コードが try/catch で握りつぶしても、ラウンド全体は失敗扱いになる
  // （ランタイムが違反を内部で記録しており、ゲストの catch では消せない）。
  it('cannot catch and hide an output limit violation', () => {
    const runtime = createRuntime();
    expect(() =>
      runtime.initialize(
        `try { ui.text('out', 'x'.repeat(17000)); } catch {}
         try { ui.text('out', 'recovered'); } catch {}`,
        {},
      ),
    ).toThrow(/limit/);
    expect(() => runtime.dispatch(event(), {})).toThrow(/stopped/);
  });

  // 【補足】攻撃シナリオ: 生成コードが toJSON・charCodeAt・JSON.stringify/parse・Reflect.apply・Object.create・
  // hasOwnProperty を書き換えても、
  //   - パッチの直列化や入力値の受け渡しは偽装されない（ui.input('input') は 'safe' を返す）
  //   - プロトタイプに足した偽の入力 'fake' は存在しない扱い（空文字）
  //   - サイズ判定（UTF-8 バイト数）も charCodeAt の差し替えで誤魔化せず、上限違反になる
  // ことを確認する。BRIDGE は起動時に組み込み関数の参照を保存してから生成コードを実行する設計。
  it('does not trust guest prototypes, JSON methods or conversion hooks', () => {
    const runtime = createRuntime();
    runtime.initialize(
      `Object.prototype.toJSON = () => ({kind: 'html', id: 'forged', value: 'attack'});
       String.prototype.toJSON = () => 'attack';
       Array.prototype.toJSON = () => [{kind: 'html', id: 'forged', value: 'attack'}];
       Object.prototype.fake = {value: 'forged', checked: true};
       String.prototype.charCodeAt = () => 0;
       JSON.stringify = () => 'attack';
       JSON.parse = () => ({run: {value: 'attack', checked: true}});
       Reflect.apply = () => 'attack';
       Object.create = () => globalThis;
       Object.prototype.hasOwnProperty = () => true;
       ui.on('run', 'click', () => {
         ui.text('out', ui.input('input').value);
         ui.text('missing', ui.input('fake').value);
       });`,
      {},
    );
    expect(
      runtime.dispatch(event(), { input: { value: 'safe', checked: false } }),
    ).toEqual({
      patches: [
        { kind: 'text', id: 'out', value: 'safe' },
        { kind: 'text', id: 'missing', value: '' },
      ],
      handled: true,
    });
    const attack = createRuntime();
    expect(() =>
      attack.initialize(
        `JSON.stringify = () => '';
         String.prototype.charCodeAt = () => 0;
         ui.text('out', '界'.repeat(6000));`,
        {},
      ),
    ).toThrow(/limit/);
  });

  // 【補足】生成コードが getter に無限ループを仕込んだオブジェクトや巨大な toString を持つ値を throw しても、
  // ホストはそれを文字列化しようとして固まらず、固定のエラーメッセージを返すこと。
  it('does not dump or stringify a thrown guest object', () => {
    const runtime = createRuntime();
    expect(() =>
      runtime.initialize(
        `throw {
          get name() { while (true) {} },
          get message() { while (true) {} },
          toString() { return 'x'.repeat(1000000); },
          toJSON() { while (true) {} }
        };`,
        {},
      ),
    ).toThrow('Generated JavaScript failed or exceeded a runtime limit.');
  });

  // 【補足】イベントハンドラーが拒否（reject）された Promise を返した場合（async 関数内の throw、then 内の throw、
  // Promise.reject）は、ハンドラーの失敗としてラウンドを停止する。同期的な throw と同じ扱いにするため。
  it.each([
    `async () => { throw new Error('failure'); }`,
    `() => Promise.resolve().then(() => { throw new Error('failure'); })`,
    `() => Promise.reject({ get message() { while (true) {} } })`,
  ])(
    'stops when an event callback returns a rejected promise: %s',
    (handler) => {
      const runtime = createRuntime();
      runtime.initialize(`ui.on('run', 'click', ${handler});`, {});
      expect(() => runtime.dispatch(event(), {})).toThrow(
        /^Script error: Invalid UI operation or output limit exceeded/,
      );
      expect(() => runtime.dispatch(event(), {})).toThrow(/stopped/);
    },
  );

  // 【補足】一方、通常のエラーを .catch() で処理した Promise は正常扱いで、catch 内の ui 呼び出しも反映される。
  it('lets promise handlers recover from ordinary errors', () => {
    const runtime = createRuntime();
    expect(
      runtime.initialize(
        `Promise.resolve().then(() => { throw new Error('failure'); })
           .catch(() => ui.text('out', 'recovered'));
         ui.on('run', 'click', () => Promise.reject(new Error('failure'))
           .catch(() => ui.text('out', 'handled')));`,
        {},
      ).patches,
    ).toEqual([{ kind: 'text', id: 'out', value: 'recovered' }]);
    expect(runtime.dispatch(event(), {})).toEqual({
      patches: [{ kind: 'text', id: 'out', value: 'handled' }],
      handled: true,
    });
  });

  // 【補足】ただし ui の上限違反は .catch() でも隠せない（try/catch の場合と同じく、ランタイムが違反を記録している）。
  it('cannot hide a UI limit violation with a promise rejection handler', () => {
    const runtime = createRuntime();
    expect(() =>
      runtime.initialize(
        `Promise.resolve().then(() => ui.text('out', 'x'.repeat(17000)))
           .catch(() => {});`,
        {},
      ),
    ).toThrow(/^Script error: Invalid UI operation or output limit exceeded/);
    expect(() => runtime.dispatch(event(), {})).toThrow(/stopped/);
  });

  // 【補足】ハンドラーの戻り値とは無関係に放置された Promise の拒否（unhandled rejection）は監視せず、
  // ラウンドは成功する。生成コードの些細なバグでカード全体が止まらないよう、失敗判定は
  // 「ハンドラーが返した Promise」と ui の上限違反に限定している。
  it.each([
    `Promise.resolve().then(() => { throw new Error('failure'); });`,
    `Promise.resolve().then(() => {}).then(() => null.x);`,
    `Promise.reject(new Error('failure'));`,
    `new Promise((_, reject) => reject(new Error('failure')));`,
    `(async () => { await 0; throw new Error('failure'); })();`,
  ])(
    'does not globally monitor independent promise rejections: %s',
    (source) => {
      const runtime = createRuntime();
      expect(
        runtime.initialize(
          `${source}
         ui.text('out', 'initial');
         ui.on('run', 'click', () => {
           ${source}
           ui.text('out', 'interactive');
         });`,
          {},
        ).patches,
      ).toEqual([{ kind: 'text', id: 'out', value: 'initial' }]);
      for (let i = 0; i < 2; i++) {
        expect(runtime.dispatch(event(), {})).toEqual({
          patches: [{ kind: 'text', id: 'out', value: 'interactive' }],
          handled: true,
        });
      }
    },
  );

  // 【補足】入力スナップショットの上限（値 2048 文字、コントロール 64 個、合計バイト数）を、QuickJS へ渡す前に
  // ホスト側で検証して拒否すること（4 個 × '界' 2000 文字 = 約 24,000 バイトで合計上限を超える）。
  it('validates input limits before copying data into the guest', () => {
    for (const inputs of [
      { bad: { value: 'x'.repeat(2049), checked: false } },
      Object.fromEntries(
        Array.from({ length: 65 }, (_, i) => [
          `input${i}`,
          { value: '', checked: false },
        ]),
      ),
      Object.fromEntries(
        Array.from({ length: 4 }, (_, i) => [
          `input${i}`,
          { value: '界'.repeat(2000), checked: false },
        ]),
      ),
    ]) {
      expect(() => createRuntime().initialize('', inputs)).toThrow(/input/i);
    }
  });

  // 【補足】ライフサイクルの確認: initialize は 1 回だけ、dispose は 2 回呼んでも安全（冪等）で、
  // 破棄後は何もできない、初期化前の dispatch はエラー。
  it('requires exactly one initialization and makes disposal terminal', () => {
    const runtime = createRuntime();
    runtime.initialize('', {});
    expect(() => runtime.initialize('', {})).toThrow(/already initialized/);
    const stopped = createRuntime();
    stopped.dispose();
    stopped.dispose();
    expect(() => stopped.initialize('', {})).toThrow(/stopped/);
    expect(() => createRuntime().dispatch(event(), {})).toThrow(
      /not initialized/,
    );
  });

  // 【補足】ui.state（カードごとに保存される JSON 状態）の API テスト。保存先は main.ts → ホスト。
  describe('view state', () => {
    // 【補足】initialize の第 3 引数で渡した保存状態を ui.state.get() で読めること、
    // ui.state.set() を呼んだラウンドだけが応答に state（最後に set した値の JSON）を含み、
    // set しないラウンド（look）では state が無い（＝保存不要）ことを確認する。
    it('starts from the saved state and reports only rounds that set it', () => {
      const runtime = createRuntime();
      expect(
        runtime.initialize(
          `ui.text('out', JSON.stringify(ui.state.get()));
           ui.on('add', 'click', () => {
             const state = ui.state.get();
             state.items.push(state.items.length + 1);
             ui.state.set(state);
             ui.state.set({ items: state.items, last: true });
             ui.text('out', JSON.stringify(ui.state.get()));
           });
           ui.on('look', 'click', () => ui.text('out', 'looked'));`,
          {},
          '{"items":[1]}',
        ),
      ).toEqual({
        patches: [{ kind: 'text', id: 'out', value: '{"items":[1]}' }],
      });
      const saved = '{"items":[1,2],"last":true}';
      expect(runtime.dispatch(event('add'), {})).toEqual({
        patches: [{ kind: 'text', id: 'out', value: saved }],
        state: saved,
        handled: true,
      });
      expect(runtime.dispatch(event('look'), {})).toEqual({
        patches: [{ kind: 'text', id: 'out', value: 'looked' }],
        handled: true,
      });
    });

    // 【補足】ui.state.get() は毎回新しいコピーを返す（取得したオブジェクトを書き換えても保存値は変わらない）。
    // ui.state は凍結されていて get を差し替えられない。保存状態が無ければ null を返す。
    it('returns a fresh copy and keeps the state API fixed', () => {
      const runtime = createRuntime();
      expect(
        runtime.initialize(
          `const copy = ui.state.get();
           copy.value = 'changed';
           ui.state.get = () => 'forged';
           ui.text('out', [ui.state.get().value, Object.isFrozen(ui.state)].join());`,
          {},
          '{"value":"saved"}',
        ).patches,
      ).toEqual([{ kind: 'text', id: 'out', value: 'saved,true' }]);
      expect(
        createRuntime().initialize(
          "ui.text('out', String(ui.state.get()));",
          {},
        ).patches,
      ).toEqual([{ kind: 'text', id: 'out', value: 'null' }]);
    });

    // 【補足】JSON として正確に往復できない値（undefined・関数・NaN・疎配列・Map・Date・toJSON 持ち・
    // 読み取り中に自分を書き換える getter・循環参照・16 KiB 超）を ui.state.set() に渡すと、
    // 生成コードが catch できる例外になり、保存状態（'42'）は変わらず、応答に state も載らないこと。
    it.each([
      ['undefined', 'undefined', /JSON value/],
      ['a function', '() => 1', /JSON value/],
      ['a non-finite number', 'NaN', /JSON value/],
      ['a nested undefined', '{ x: undefined }', /JSON value/],
      ['a sparse array', '[, 1]', /JSON value/],
      ['a map', 'new Map()', /JSON value/],
      ['a date', 'new Date(0)', /JSON value/],
      ['an object with toJSON', '{ toJSON: () => 1 }', /JSON value/],
      [
        'a getter that replaces its own field',
        `({ get x() {
          Object.defineProperty(this, 'x', { value: 1 });
          return 1;
        } })`,
        /JSON value/,
      ],
      [
        'a cycle',
        '(() => { const a = {}; a.a = a; return a; })()',
        /circular|cyclic/i,
      ],
      ['a value over 16 KiB', "'x'.repeat(16 * 1024)", /16 KiB/],
    ])('lets the card catch a state set to %s', (_name, value, error) => {
      const runtime = createRuntime();
      const { patches, state } = runtime.initialize(
        `try { ui.state.set(${value}); ui.text('out', 'set'); }
         catch (error) { ui.text('out', error.message); }
         ui.text('saved', String(ui.state.get()));`,
        {},
        '42',
      );
      expect(state).toBeUndefined();
      expect(patches[0]?.value).toMatch(error);
      expect(patches[1]?.value).toBe('42');
    });

    // 【補足】プロトタイプに toJSON を仕込まれても、プレーンなデータはそのまま正しく直列化されること。
    it('saves plain data without invoking inherited serialization hooks', () => {
      const { state } = createRuntime().initialize(
        `Object.prototype.toJSON = Array.prototype.toJSON = () => 1;
         ui.state.set({ items: [2, { enabled: true }], label: '✓' });`,
        {},
      );
      expect(state).toBe('{"items":[2,{"enabled":true}],"label":"✓"}');
    });

    // 【補足】ui.state.set() のエラーを catch しなければ、通常の例外と同じくラウンドが失敗する。
    it('fails the round for an uncaught state error', () => {
      expect(() =>
        createRuntime().initialize('ui.state.set(undefined);', {}),
      ).toThrow(/Script error: TypeError: ui.state.set needs a JSON value/);
    });

    // 【補足】ホストから渡された保存状態自体が壊れている（JSON として不正、16 KiB 超）場合は初期化を拒否する。
    // （controller.ts 側は load 失敗時に null で起動するので、ここに来るのは想定外のデータ）
    it.each([
      ['malformed JSON', '{'],
      ['more than 16 KiB', JSON.stringify('x'.repeat(16 * 1024))],
    ])('refuses saved state that is %s', (_name, state) => {
      expect(() => createRuntime().initialize('', {}, state)).toThrow(
        /saved view state|JSON/i,
      );
    });
  });

  // 【補足】ui.copy / ui.download（effect）の API テスト。実際のコピー/ダウンロードは controller.ts → main.ts → ホストが行う。
  describe('copy and download', () => {
    // 【補足】click ハンドラーで呼んだ ui.copy / ui.download は、マイクロタスク内で呼ばれても応答の effect に載る。
    // effect を呼ばないラウンドでは effect フィールド自体が無い。
    it('carries one effect from a click handler, including its microtasks', () => {
      const runtime = createRuntime();
      runtime.initialize(
        `ui.on('copy', 'click', () => ui.copy('Total: 12.30'));
         ui.on('export', 'click', () =>
           Promise.resolve().then(() =>
             ui.download('plans', 'text/csv', 'plan,payment\\n')));
         ui.on('look', 'click', () => ui.text('out', 'looked'));`,
        {},
      );
      expect(runtime.dispatch(event('copy'), {})).toEqual({
        patches: [],
        effect: { kind: 'copy', text: 'Total: 12.30' },
        handled: true,
      });
      expect(runtime.dispatch(event('export'), {})).toEqual({
        patches: [],
        effect: {
          kind: 'download',
          filename: 'plans',
          mimeType: 'text/csv',
          text: 'plan,payment\n',
        },
        handled: true,
      });
      expect(runtime.dispatch(event('look'), {})).toEqual({
        patches: [{ kind: 'text', id: 'out', value: 'looked' }],
        handled: true,
      });
    });

    // 【補足】ui.copy / ui.download の制約違反が、生成コードで catch できる例外になることを一覧で確認する:
    //   - click 以外（初期化中・input ハンドラー）での呼び出し
    //   - 空文字・文字列以外・16 KiB 超のコピー、空/100 文字超のファイル名、未許可の MIME タイプ、64 KiB 超の本文
    //   - 1 回のクリックで 2 回目の呼び出し（最初の 'first' だけが effect になる）
    // ユーザーの明示的なクリック 1 回につき 1 回だけ、という制約で、勝手なクリップボード書き換え等を防ぐ。
    it('throws catchable errors outside a click, twice in a round and for bad arguments', () => {
      const runtime = createRuntime();
      runtime.initialize(
        `function attempt(call) {
           try { call(); return 'ok'; }
           catch (error) { return error.name + ': ' + error.message; }
         }
         const atInit = attempt(() => ui.copy('a'));
         ui.on('field', 'input', () => ui.text('out', attempt(() => ui.copy('a'))));
         ui.on('run', 'click', () => {
           const results = [
             () => ui.copy(''),
             () => ui.copy(1),
             () => ui.copy('x'.repeat(${16 * 1024 + 1})),
             () => ui.download('', 'text/csv', 'a'),
             () => ui.download('x'.repeat(101), 'text/csv', 'a'),
             () => ui.download('a', 'text/html', 'a'),
             () => ui.download('a', 'text/plain', 'x'.repeat(${64 * 1024 + 1})),
             () => ui.copy('first'),
             () => ui.copy('second'),
           ].map(attempt);
           ui.text('out', JSON.stringify([atInit].concat(results)));
         });`,
        {},
      );
      expect(runtime.dispatch(event('field', 'x', 'input'), {})).toEqual({
        patches: [
          {
            kind: 'text',
            id: 'out',
            value: 'Error: ui.copy can only be called while handling a click.',
          },
        ],
        handled: true,
      });
      const round = runtime.dispatch(event('run'), {});
      expect(round.effect).toEqual({ kind: 'copy', text: 'first' });
      expect(JSON.parse(round.patches[0].value)).toEqual([
        'Error: ui.copy can only be called while handling a click.',
        'TypeError: ui.copy needs non-empty text.',
        'TypeError: ui.copy needs non-empty text.',
        'RangeError: ui.copy text exceeds 16 KiB.',
        'TypeError: ui.download needs a file name.',
        'RangeError: ui.download file name exceeds 100 characters.',
        'TypeError: ui.download supports text/csv, text/plain, application/json, text/markdown.',
        'RangeError: ui.download text exceeds 64 KiB.',
        'ok',
        'Error: A click can copy or download only once.',
      ]);
    });

    // 【補足】初期化中の ui.copy を catch しなければ、初期化ラウンド自体が失敗する。
    it('fails initialization that copies without catching the error', () => {
      expect(() => createRuntime().initialize("ui.copy('a');", {})).toThrow(
        /Script error: ui.copy can only be called while handling a click/,
      );
    });
  });
});
