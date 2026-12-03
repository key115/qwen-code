/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Generated UI の表示面 ViewSurface
// （integrations/generated-ui/src/app/surface.ts）を、Web Shell 本体を介さず単体で E2E 検証する。
// surface.ts を esbuild でブラウザー用 IIFE（即時実行関数）にバンドルし、空のページへ
// <script> として注入して動かす。主な検証点:
// - mount() 時の radio の初期チェック状態がサニタイズ（DOMPurify）後も保たれる
// - script 要素や onclick 属性はサニタイズで除去される（XSS 対策）
// - apply()（Worker からのパッチ適用）がユーザーの新しい入力を上書きしない
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, test } from '@playwright/test';

// 【補足】beforeAll でバンドルした 3 種類のテスト用スクリプト（テストごとに 1 つ使う）。
let script: string;
let selectionScript: string;
let radioScript: string;

// 【補足】contents（ESM ソース文字列）を surface.ts のあるディレクトリ基準で解決・バンドルし、
// ページへそのまま注入できる JS 文字列を返す。write: false でファイルに書かずメモリ上で受け取る。
async function bundleSurface(contents: string): Promise<string> {
  const result = await build({
    stdin: {
      resolveDir: fileURLToPath(
        new URL(
          '../../../../integrations/generated-ui/src/app/',
          import.meta.url,
        ),
      ),
      contents,
    },
    bundle: true,
    platform: 'browser',
    format: 'iife',
    write: false,
  });
  return result.outputFiles[0].text;
}

// 【補足】各スクリプトの内容:
// - script: radio を含む HTML を mount し、ボタンで text 更新 / radio を含む HTML 挿入のパッチを適用する
// - selectionScript: select の option を作り直すパッチを、capture 時点の入力（inputs）付きで適用する
// - radioScript: 同じ name の radio グループへ checked な radio を挿入するパッチを、capture 時点の入力付きで適用する
// apply() の第 2 引数（inflightInputs）は「Worker へ送った時点の入力」。適用時の入力と違えば
// ユーザーが後から編集したとみなし、パッチ全体を破棄（superseded）する。
test.beforeAll(async () => {
  script = await bundleSurface(`
        import { ViewSurface } from './surface.ts';
        const frame = document.querySelector('iframe');
        const snapshot = document.querySelector('#snapshot');
        const surface = new ViewSurface(frame, () => {}, (message) => {
          throw new Error(message);
        });
        surface.mount(
          '<input id="plan-a" type="radio" name="plan" value="a">' +
          '<input id="plan-b" type="radio" name="plan" value="b" checked>' +
          '<input id="alone" type="radio" name="solo" checked onclick="alert(1)">' +
          '<div id="dynamic"></div><p id="answer"></p><script>alert(1)</script>',
          '',
        ).then((inputs) => { snapshot.textContent = JSON.stringify(inputs); });
        document.querySelector('#update').onclick = () => {
          surface.apply([{ kind: 'text', id: 'answer', value: 'Updated' }]);
          snapshot.textContent = JSON.stringify(surface.inputs());
        };
        document.querySelector('#insert').onclick = () => {
          surface.apply([{
            kind: 'html', id: 'dynamic',
            value: '<input id="new-a" type="radio" name="new" value="a" checked>' +
              '<input id="new-b" type="radio" name="new" value="b" checked onclick="alert(1)">' +
              '<script>alert(1)</script>',
          }]);
          snapshot.textContent = JSON.stringify(surface.inputs());
        };
  `);
  selectionScript = await bundleSurface(`
    import { ViewSurface } from './surface.ts';
    const surface = new ViewSurface(document.querySelector('iframe'), () => {}, (message) => {
      throw new Error(message);
    });
    const options = '<option value="1">One</option><option value="2">Two</option>';
    surface.mount('<select id="rate">' + options + '</select><output id="answer">Initial</output>', '');
    let inputs;
    document.querySelector('#capture').onclick = () => { inputs = surface.inputs(); };
    document.querySelector('#rebuild').onclick = () => {
      surface.apply([
        { kind: 'html', id: 'rate', value: options },
        { kind: 'text', id: 'answer', value: 'Rebuilt' },
      ], inputs);
    };
  `);
  radioScript = await bundleSurface(`
    import { ViewSurface } from './surface.ts';
    const surface = new ViewSurface(document.querySelector('iframe'), () => {}, (message) => {
      throw new Error(message);
    });
    surface.mount(
      '<input id="plan-a" type="radio" name="plan" checked>' +
      '<input id="plan-b" type="radio" name="plan">' +
      '<div id="dynamic"></div><output id="answer">Initial</output>',
      '',
    );
    let inputs;
    document.querySelector('#capture').onclick = () => { inputs = surface.inputs(); };
    document.querySelector('#insert').onclick = () => {
      surface.apply([
        { kind: 'html', id: 'dynamic', value: '<input id="plan-c" type="radio" name="plan" checked>' },
        { kind: 'text', id: 'answer', value: 'Inserted' },
      ], inputs);
    };
  `);
});

// 【補足】radio の既定値とユーザー編集が、サニタイズ付きの更新を経ても保たれることを検証する。
// 1. 初期表示: HTML の checked 属性どおりにチェックされ、script/onclick は除去されている
// 2. ユーザーが plan-a を選んだ後に text 更新パッチを当てても、選択は plan-a のまま
// 3. 別グループの radio を挿入しても、既存グループの選択は変わらず、挿入分の checked も反映される
// pageerror を集めて、最後にページ内エラーが無いことも確認する。
test('generated radio defaults and user edits survive sanitized updates @smoke', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setContent(
    '<iframe title="Generated view" style="width:600px;height:200px"></iframe>' +
      '<button id="update">Update text</button><button id="insert">Insert radios</button>' +
      '<output id="snapshot"></output>',
  );
  await page.addScriptTag({ content: script });
  const view = page.frameLocator('iframe');
  await expect(view.locator('#plan-b')).toBeChecked();
  await expect(view.locator('#plan-a')).not.toBeChecked();
  await expect(view.locator('#alone')).toBeChecked();
  const snapshot = async () =>
    JSON.parse((await page.locator('#snapshot').textContent())!);
  expect(await snapshot()).toEqual({
    'plan-a': { value: 'a', checked: false },
    'plan-b': { value: 'b', checked: true },
    alone: { value: 'on', checked: true },
  });
  await expect(view.locator('script,[onclick]')).toHaveCount(0);

  await view.locator('#plan-a').check();
  await page.getByRole('button', { name: 'Update text' }).click();
  await expect(view.locator('#answer')).toHaveText('Updated');
  await expect(view.locator('#plan-a')).toBeChecked();
  await expect(view.locator('#plan-b')).not.toBeChecked();
  expect(await snapshot()).toMatchObject({
    'plan-a': { checked: true },
    'plan-b': { checked: false },
  });

  await page.getByRole('button', { name: 'Insert radios' }).click();
  await expect(view.locator('#new-a')).not.toBeChecked();
  await expect(view.locator('#new-b')).toBeChecked();
  await expect(view.locator('#plan-a')).toBeChecked();
  expect(await snapshot()).toMatchObject({
    'new-a': { value: 'a', checked: false },
    'new-b': { value: 'b', checked: true },
  });
  await expect(view.locator('script,[onclick]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

// 【補足】select の option を作り直すパッチについて:
// 1 回目は「ラウンド開始（capture）後にユーザーが 2 を選んだ」ので、パッチは破棄され値 2・表示 Initial のまま。
// 2 回目は編集なしの新しいラウンドなので、パッチが適用され値は先頭の 1 に戻り、表示は Rebuilt になる。
test('generated dropdown rebuilding preserves newer edits and accepts a fresh round @smoke', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setContent(
    '<iframe title="Generated view" style="width:600px;height:200px"></iframe>' +
      '<button id="capture">Start round</button><button id="rebuild">Deliver rebuild</button>',
  );
  await page.addScriptTag({ content: selectionScript });
  const view = page.frameLocator('iframe');
  await expect(view.locator('#rate')).toHaveValue('1');
  await page.getByRole('button', { name: 'Start round' }).click();
  await view.locator('#rate').selectOption('2');
  await page.getByRole('button', { name: 'Deliver rebuild' }).click();
  await expect(view.locator('#rate')).toHaveValue('2');
  await expect(view.locator('#answer')).toHaveText('Initial');

  await page.getByRole('button', { name: 'Start round' }).click();
  await page.getByRole('button', { name: 'Deliver rebuild' }).click();
  await expect(view.locator('#rate')).toHaveValue('1');
  await expect(view.locator('#answer')).toHaveText('Rebuilt');
  expect(errors).toEqual([]);
});

// 【補足】同じ radio グループへ checked な radio を挿入するパッチについて:
// 1 回目はラウンド開始後にユーザーが plan-b を選んだので、挿入は破棄（plan-c は作られない）。
// 2 回目は編集なしなので挿入が適用され、グループの選択は plan-c に移る。
test('generated radio insertion preserves newer group selections and accepts a fresh round @smoke', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setContent(
    '<iframe title="Generated view" style="width:600px;height:200px"></iframe>' +
      '<button id="capture">Start round</button><button id="insert">Deliver insertion</button>',
  );
  await page.addScriptTag({ content: radioScript });
  const view = page.frameLocator('iframe');
  await expect(view.locator('#plan-a')).toBeChecked();
  await page.getByRole('button', { name: 'Start round' }).click();
  await view.locator('#plan-b').check();
  await page.getByRole('button', { name: 'Deliver insertion' }).click();
  await expect(view.locator('#plan-b')).toBeChecked();
  await expect(view.locator('#plan-a')).not.toBeChecked();
  await expect(view.locator('#plan-c')).toHaveCount(0);
  await expect(view.locator('#answer')).toHaveText('Initial');

  await page.getByRole('button', { name: 'Start round' }).click();
  await page.getByRole('button', { name: 'Deliver insertion' }).click();
  await expect(view.locator('#plan-b')).not.toBeChecked();
  await expect(view.locator('#plan-c')).toBeChecked();
  await expect(view.locator('#answer')).toHaveText('Inserted');
  expect(errors).toEqual([]);
});
