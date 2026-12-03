/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import variant from '@jitl/quickjs-singlefile-mjs-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createShowResult } from '../contracts.js';
import { ViewController, type ViewState } from './controller.js';
import { UiRuntime } from './runtime.js';
import type { UiWorkerRequest, UiWorkerResponse } from './runtime-contract.js';
import { ViewSurface } from './surface.js';

// 【補足】このファイルの役割: ViewController（controller.ts）・ViewSurface（surface.ts）・UiRuntime（runtime.ts）を
// 本物同士で組み合わせた結合テスト。DOM は jsdom（先頭の @vitest-environment 指定で有効化）、
// 生成 JS の実行は本物の QuickJS で行い、Web Worker だけを同期的な偽物に置き換える。
// 主な関心は「Worker の応答待ちの間にユーザーが入力を変えたとき、古い応答がユーザーの新しい入力を
// 上書きしないこと（surface.ts の apply() が superseded として丸ごと破棄する）」と、
// 破棄後に次のラウンドで正しい表示へ追いつくこと。

// 【補足】QuickJS の WASM モジュールは読み込みが重いので beforeAll で 1 回だけ作り、全テストで共有する。
// 各テスト後はコントローラーを停止し、jsdom の body を空にして iframe を片付ける。
let module: QuickJSWASMModule;
const controllers: ViewController[] = [];
beforeAll(async () => {
  module = await newQuickJSWASMModuleFromVariant(variant);
});
afterEach(() => {
  controllers.splice(0).forEach((controller) => controller.stop());
  document.body.replaceChildren();
});

// 【補足】結合テスト用の組み立て関数。手順:
//   1. jsdom 上に iframe を作り、本物の ViewSurface を生成。mount() だけを差し替えて、
//      srcdoc の読み込み待ちをせず iframe の文書へ直接 attach する（jsdom では iframe の load が実ブラウザと異なるため）
//   2. 偽 Worker は postMessage された要求を requests 配列に溜めるだけ。応答は deliver() を呼ぶまで返さない
//   3. deliver(): 溜まった要求を 1 件取り出し、本物の UiRuntime で init / dispatch して応答を onmessage に渡す
//   4. 最初の deliver() で init を処理してから返す
// deliver() を呼ぶタイミングをテストが制御できるので、「応答待ちの間にユーザーが操作した」状況を再現できる。
// click() / enter() は iframe 内の要素に DOM イベントを発火して、ユーザー操作を模す。
async function harness(
  javascript: string,
  html = '<input id="rate" type="number" value="20"><button id="resetButton">Reset</button><button id="calculate">Calculate</button><output id="answer"></output><output id="eventValue"></output>',
) {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  const content = frame.contentDocument!;
  const runtime = new UiRuntime(module);
  const requests: UiWorkerRequest[] = [];
  const states: ViewState[] = [];
  const worker = {
    onmessage: null as Worker['onmessage'],
    onerror: null as Worker['onerror'],
    postMessage: (request: UiWorkerRequest) => requests.push(request),
    terminate: () => runtime.dispose(),
  };
  const surface = new ViewSurface(
    frame,
    (event) => controller.event(event),
    (error) => controller.fail(error),
  );
  surface.mount = async (html, css) => {
    surface.attach(content, html, css);
    return surface.inputs();
  };
  const controller = new ViewController(
    surface,
    async () => worker,
    () => {},
    (state) => states.push(state),
  );
  controllers.push(controller);
  await controller.receive(
    createShowResult({
      title: 'Input ordering',
      summary: 'Synthetic double calculation.',
      html,
      css: '',
      javascript,
    }),
  );
  const deliver = () => {
    const request = requests.shift()!;
    let response: UiWorkerResponse;
    if (request.type === 'init') {
      response = {
        sequence: request.sequence,
        ...runtime.initialize(
          request.javascript,
          request.inputs,
          request.state,
        ),
        execution: 'initialized',
      };
    } else {
      const { patches, handled } = runtime.dispatch(
        request.event,
        request.inputs,
      );
      response = {
        sequence: request.sequence,
        patches,
        execution: handled ? 'handled' : 'unhandled',
      };
    }
    Reflect.apply(worker.onmessage!, worker, [{ data: response }]);
  };
  deliver();
  const input = content.getElementById('rate') as HTMLInputElement;
  const click = (id: string) =>
    content
      .getElementById(id)!
      .dispatchEvent(new Event('click', { bubbles: true }));
  const enter = (value: string) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  return {
    content,
    input,
    click,
    enter,
    deliver,
    controller,
    states,
    requests,
  };
}

describe('interactions while a worker response is pending', () => {
  // 【補足】Reset ボタン（rate を空にする）の処理中にユーザーが 'newer' と入力した場合:
  //   1. Reset の応答は rate を上書きするので丸ごと破棄され、answer も 0 のまま
  //   2. 続く input の応答は適用され、入力値 'newer' が残る
  //   3. ただし生成 JS 内の変数 count（ゲスト側の状態）は破棄されず 1 のまま進んでいるので、
  //      次の Reset で answer は 2 になる
  // パッチの破棄は表示だけで、生成コード内部の状態は巻き戻さない、という仕様を確認している。
  it('keeps guest mutations after discarding patches and catches up on a fresh render', async () => {
    const h = await harness(
      `let count = 0;
      ui.on('resetButton', 'click', () => {
        count++;
        ui.text('answer', String(count));
        ui.value('rate', '');
      });
      ui.on('rate', 'input', () => ui.text('eventValue', ui.input('rate').value));`,
      '<input id="rate"><button id="resetButton">Add</button><output id="answer">0</output><output id="eventValue"></output>',
    );
    h.click('resetButton');
    h.enter('newer');
    h.deliver();
    expect(h.content.getElementById('answer')!.textContent).toBe('0');
    h.deliver();
    expect(h.input.value).toBe('newer');
    expect(h.content.getElementById('eventValue')!.textContent).toBe('newer');
    expect(h.content.getElementById('answer')!.textContent).toBe('0');

    h.click('resetButton');
    h.deliver();
    expect(h.content.getElementById('answer')!.textContent).toBe('2');
    expect(h.input.value).toBe('');
  });

  it.each([
    [
      'dropdown options',
      'html',
      'rate',
      '<option value="1">One</option><option value="2">Two</option>',
    ],
    [
      'containing markup',
      'html',
      'controls',
      '<select id="rate"><option value="1">One</option><option value="2">Two</option></select>',
    ],
    ['dropdown text', 'text', 'rate', 'Cleared'],
  ])(
    // 【補足】古いラウンドがドロップダウン（select）の中身を作り直す 3 パターン:
    //   - ui.html で option 群を入れ替える / 親要素ごと select を作り直す / ui.text で中身を文字列にする
    // いずれも選択値を変えてしまうので、ユーザーが新しく '2' を選んでいたら古いラウンドは破棄され、
    // select 要素自体も置き換わらず（同じ DOM ノードのまま）、続く change の応答で '2' が反映されることを確認する。
    'preserves a newer selection when an old round replaces %s',
    async (_name, kind, id, value) => {
      const h = await harness(
        `ui.on('resetButton', 'click', () => {
        ui.${kind}('${id}', ${JSON.stringify(value)});
        ui.text('answer', 'stale');
      });
      ui.on('rate', 'change', (event) => {
        ui.text('answer', ui.input('rate').value);
        ui.text('eventValue', event.value);
      });`,
        '<div id="controls"><select id="rate"><option value="1">One</option><option value="2">Two</option></select></div><button id="resetButton">Reset</button><output id="answer">Initial</output><output id="eventValue"></output>',
      );
      h.click('resetButton');
      h.input.value = '2';
      h.input.dispatchEvent(new Event('change', { bubbles: true }));
      h.deliver();
      expect(h.content.getElementById('rate')).toBe(h.input);
      expect(h.input.value).toBe('2');
      expect(h.content.getElementById('answer')!.textContent).toBe('Initial');
      h.deliver();
      expect(h.content.getElementById('answer')!.textContent).toBe('2');
      expect(h.content.getElementById('eventValue')!.textContent).toBe('2');
    },
  );

  // 【補足】ユーザーが新しい編集をしていなければ、select の作り直しは許可される（選択が '1' に戻る）。
  // 次の calculate イベントは送信時点で入力を読み直すので、作り直し後の値 '1' で計算されることを確認する。
  it('allows dropdown rebuilding without a newer edit and rereads it for the next event', async () => {
    const h = await harness(
      `ui.on('resetButton', 'click', () => {
        ui.html('rate', '<option value="1">One</option><option value="2">Two</option>');
        ui.text('answer', 'Rebuilt');
      });
      ui.on('calculate', 'click', () => ui.text('answer', ui.input('rate').value));`,
      '<select id="rate"><option value="1">One</option><option value="2" selected>Two</option></select><button id="resetButton">Reset</button><button id="calculate">Calculate</button><output id="answer"></output>',
    );
    h.click('resetButton');
    h.click('calculate');
    h.deliver();
    expect(h.input.value).toBe('1');
    expect(h.content.getElementById('answer')!.textContent).toBe('Rebuilt');
    h.deliver();
    expect(h.content.getElementById('answer')!.textContent).toBe('1');
  });

  // 【補足】古いラウンドでも、ユーザーが変えたコントロールに影響しない HTML 更新（answer の中身だけ）は適用される。
  // ただし古い値に基づくので lastUpdate は 'outdated'、キューに change が残るので captureSnapshot は 'busy'。
  // change の処理後に最新値 '2' のスナップショットが取れる。
  it('allows HTML updates that leave a newer selection unchanged', async () => {
    const h = await harness(
      `ui.on('resetButton', 'click', () => ui.html('answer', '<strong>Updated</strong>'));
      ui.on('rate', 'change', (event) => ui.text('eventValue', event.value));`,
      '<select id="rate"><option value="1">One</option><option value="2">Two</option></select><button id="resetButton">Reset</button><output id="answer"></output><output id="eventValue"></output>',
    );
    h.click('resetButton');
    h.input.value = '2';
    h.input.dispatchEvent(new Event('change', { bubbles: true }));
    h.deliver();
    expect(h.input.value).toBe('2');
    expect(h.content.querySelector('#answer strong')?.textContent).toBe(
      'Updated',
    );
    expect(h.states.at(-1)).toMatchObject({
      phase: 'running',
      lastUpdate: 'outdated',
    });
    expect(h.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'busy',
    });
    h.deliver();
    expect(h.content.getElementById('eventValue')!.textContent).toBe('2');
    expect(h.controller.captureSnapshot()).toMatchObject({
      ok: true,
      snapshot: { inputs: { rate: { value: '2' } } },
    });
  });

  // 【補足】古いラウンドの ui.value('rate', '50') は、たまたまユーザーの新しい入力 '50' と同じ値でも破棄される
  // （ユーザーが変えたコントロールへの明示的な value 書き込みは無条件で superseded 扱い）。answer も更新されない。
  it('still discards stale explicit value writes even if they match the newer value', async () => {
    const h = await harness(`ui.on('resetButton', 'click', () => {
      ui.value('rate', '50');
      ui.text('answer', 'stale');
    });`);
    h.click('resetButton');
    h.enter('50');
    h.deliver();
    expect(h.input.value).toBe('50');
    expect(h.content.getElementById('answer')!.textContent).toBe('');
    h.deliver();
  });

  // 【補足】Reset（rate = 10）と Calculate を連続クリックした場合、Calculate はキュー投入時の値（20）ではなく
  // 送信時点の値（Reset 適用後の 10）で計算され、answer が 20 になる（controller.ts の next() が送信時に読み直すため）。
  it('recalculates from a preceding reset rather than the queued stale snapshot', async () => {
    const h = await harness(`
      function calculate() { ui.text('answer', String(Number(ui.input('rate').value) * 2)); }
      ui.on('resetButton', 'click', () => { ui.value('rate', '10'); calculate(); });
      ui.on('calculate', 'click', calculate);
      calculate();
    `);
    h.click('resetButton');
    h.click('calculate');
    h.deliver();
    h.deliver();
    expect(h.input.value).toBe('10');
    expect(h.content.getElementById('answer')!.textContent).toBe('20');
  });

  // 【補足】入力を正規化する（ui.value で書き戻す）ハンドラーで、'5' の応答待ち中に '50' と入力した場合、
  // '5' の応答は '50' を '5' に戻してしまうので破棄され、次の '50' の応答で answer = 100 になる。
  it('preserves a newer user edit when an older response normalizes the input', async () => {
    const h = await harness(`
      ui.on('rate', 'input', (event) => {
        const n = Number(ui.input('rate').value);
        ui.value('rate', String(n));
        ui.text('answer', String(n * 2));
        ui.text('eventValue', event.value);
      });
    `);
    h.enter('5');
    h.enter('50');
    h.deliver();
    expect(h.input.value).toBe('50');
    h.deliver();
    expect(h.input.value).toBe('50');
    expect(h.content.getElementById('answer')!.textContent).toBe('100');
    expect(h.content.getElementById('eventValue')!.textContent).toBe('50');
  });

  // 【補足】入力確定時にブラウザは input の後に change も発火する。'50' の input ラウンドの応答待ち中に
  // キューにあるのは同じ値の change 通知だけ（値は変わっていない）なので、'50' のラウンドは破棄されずに適用される。
  // 末尾の change はハンドラーが無く unhandled で、表示は変わらない。
  it("applies a round whose only queued event is the edit's own change notification", async () => {
    const h = await harness(`
      ui.on('rate', 'input', () => {
        const n = Number(ui.input('rate').value);
        ui.value('rate', String(n));
        ui.text('answer', String(n * 2));
      });
    `);
    h.enter('5');
    h.enter('50');
    h.input.dispatchEvent(new Event('change', { bubbles: true }));
    h.deliver();
    h.deliver();
    expect(h.input.value).toBe('50');
    expect(h.content.getElementById('answer')!.textContent).toBe('100');
    h.deliver();
    expect(h.content.getElementById('answer')!.textContent).toBe('100');
  });

  // 【補足】同じラウンド内で ui.html で作った入力要素に ui.value で値を入れ、ui.input で読み返せること
  // （runtime.ts がラウンド内の変更をゲスト側の入力スナップショットにも反映していること）を確認する。
  it('reads back a value set on a control created earlier in the same round', async () => {
    const h = await harness(
      `
      ui.on('calculate', 'click', () => {
        ui.html('eventValue', '<input id="fresh">');
        ui.value('fresh', '9');
        ui.text('answer', ui.input('fresh').value);
      });
    `,
      '<input id="rate" type="number" value="20"><button id="resetButton">Reset</button><button id="calculate">Calculate</button><output id="answer"></output><div id="eventValue"></div>',
    );
    h.click('calculate');
    h.deliver();
    const fresh = h.content.getElementById('fresh') as HTMLInputElement;
    expect(fresh.value).toBe('9');
    expect(h.content.getElementById('answer')!.textContent).toBe('9');
  });

  // 【補足】select で '2' を選んだときの input → change の組み合わせ。input ラウンドの書き戻し（同じ値）は
  // 後続の change 通知があっても適用され、change ラウンドでイベント種別と値（'change:2'）が届くことを確認する。
  it('applies a select commit despite the trailing change notification', async () => {
    const h = await harness(
      `ui.on('rate', 'input', () => {
        const value = ui.input('rate').value;
        ui.value('rate', value);
        ui.text('answer', '$' + Number(value) * 10);
      });
      ui.on('rate', 'change', (event) => ui.text('eventValue', event.type + ':' + event.value));`,
      '<select id="rate"><option value="1">One</option><option value="2">Two</option></select><output id="answer"></output><output id="eventValue"></output>',
    );
    h.enter('2');
    h.input.dispatchEvent(new Event('change', { bubbles: true }));
    h.deliver();
    h.deliver();
    expect(h.input.value).toBe('2');
    expect(h.content.getElementById('answer')!.textContent).toBe('$20');
    expect(h.content.getElementById('eventValue')!.textContent).toBe(
      'change:2',
    );
  });

  // 【補足】input イベントを伴わず change だけで '5' → '50' と変わった場合も、本当に新しい編集として扱い、
  // '5' のラウンドを破棄して '50' のラウンドで answer = 100 にする（前のテストの「同値の change」とは区別する）。
  it('preserves a genuinely newer edit delivered only through change', async () => {
    const h = await harness(`
      ui.on('rate', 'change', () => {
        const value = ui.input('rate').value;
        ui.value('rate', value);
        ui.text('answer', String(Number(value) * 2));
      });
    `);
    for (const value of ['5', '50']) {
      h.input.value = value;
      h.input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    h.deliver();
    expect(h.input.value).toBe('50');
    expect(h.content.getElementById('answer')!.textContent).toBe('');
    h.deliver();
    expect(h.content.getElementById('answer')!.textContent).toBe('100');
  });

  // 【補足】Reset（rate = 10、answer、eventValue を更新）の応答待ち中に '7' と入力した場合、Reset ラウンドは
  // rate だけでなく派生出力（answer の 20、eventValue の文言）も含めて丸ごと破棄される。
  // 状態は running → dirty（lastUpdate: 'superseded'）になり、スナップショットは取れない。
  // Calculate を押すと最新値 7 で answer = 14 になり、seq 4 の適用済みスナップショットが取れる。
  it('discards all outputs derived from a value superseded by a queued edit', async () => {
    const h = await harness(`
      function calculate() { ui.text('answer', String(Number(ui.input('rate').value) * 2)); }
      ui.on('resetButton', 'click', () => {
        ui.value('rate', '10');
        calculate();
        ui.html('eventValue', '<strong>Reset to 10</strong>');
      });
      ui.on('calculate', 'click', calculate);
      calculate();
    `);
    h.click('resetButton');
    h.enter('7');
    h.states.length = 0;
    h.deliver();
    h.deliver();
    expect(h.input.value).toBe('7');
    expect(h.content.getElementById('answer')!.textContent).toBe('40');
    expect(h.content.getElementById('eventValue')!.textContent).toBe('');
    expect(h.states.map((state) => state.phase)).toEqual(['running', 'dirty']);
    expect(h.states.at(-1)?.lastUpdate).toBe('superseded');
    expect(h.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'dirty',
    });
    h.click('calculate');
    h.deliver();
    expect(h.content.getElementById('answer')!.textContent).toBe('14');
    expect(h.controller.captureSnapshot()).toMatchObject({
      ok: true,
      snapshot: {
        appliedSequence: 4,
        baseInputRevision: 1,
        inputRevision: 1,
        inputs: { rate: { value: '7' } },
      },
    });
  });

  // 【補足】同じドキュメントのカードが 2 枚同時に表示されていても、入力値・スナップショット・停止状態が
  // 互いに干渉しないこと（片方を停止しても、もう片方は動き続ける）を確認する。
  it('keeps two simultaneous copies of a document independent', async () => {
    const javascript = `
      function calculate() { ui.text('answer', String(Number(ui.input('rate').value) * 2)); }
      ui.on('calculate', 'click', calculate);
      calculate();
    `;
    const first = await harness(javascript);
    const second = await harness(javascript);
    first.enter('7');
    first.deliver();
    expect(first.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'dirty',
    });
    expect(second.controller.captureSnapshot()).toMatchObject({
      ok: true,
      snapshot: { inputs: { rate: { value: '20' } } },
    });
    first.controller.stop();
    second.enter('9');
    second.deliver();
    second.click('calculate');
    second.deliver();
    expect(second.content.getElementById('answer')!.textContent).toBe('18');
    expect(second.controller.captureSnapshot()).toMatchObject({
      ok: true,
      snapshot: { inputs: { rate: { value: '9' } } },
    });
    expect(first.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'stopped',
    });
  });
});
