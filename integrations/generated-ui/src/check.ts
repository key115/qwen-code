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
import { UiRuntime } from './app/runtime.js';
import type { InputValues, UiPatch } from './app/runtime-contract.js';
import type { ShowInput } from './contracts.js';

// 【補足】このファイルの役割: generated_ui_show の結果を返す前に、サーバー（Node）側で行う「事前チェック」。
// src/mcp.ts のツールハンドラーが checkDocument() を呼び、問題があれば VIEW_ERROR としてモデルに返す。
// ブラウザで表示してから失敗するより、モデルがその場で直せるほうが良いので、
//   1. HTML を正規表現ベースで簡易解析（DOM なし）して ID 規則・入力コントロールの規則を確認し、初期値を集める
//   2. 実際の表示と同じ QuickJS ランタイム（src/app/runtime.ts の UiRuntime）で JavaScript の初期化を 1 回試す
//   3. 初期化が出した更新（パッチ）が存在する要素を指しているか確認する
// という手順で検査する。ユーザー操作後にだけ起きる失敗は検出できない（ブラウザ側で別途検証される）。

// 【補足】INPUT_TYPES はサポートする <input type>、ID は要素 ID の規則（英字始まり・英数字/_/- のみ・最大 64 文字）。
// TAG は "<tag ...>" / "</tag>" を拾う正規表現で、属性値中のクォート内に ">" があっても誤って閉じないようにしている。
// ATTRIBUTE は name="..." / name='...' / name=値 / 値なし属性 のいずれかにマッチする。
const INPUT_TYPES = new Set(['text', 'number', 'range', 'checkbox', 'radio']);
const ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTRIBUTE =
  /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

// 【補足】QuickJS の WASM モジュールの読み込みは重いので、Promise をモジュール変数にキャッシュして使い回す（loadModule() 参照）。
let modulePromise: Promise<QuickJSWASMModule> | undefined;

// 【補足】HTML の文字参照（&#123; / &#x7B; / &quot; / &amp; など）を簡易デコードする。
// &amp; を最後に処理するのは、"&amp;lt;" を "<" と二重デコードしてしまわないため。
function decode(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, code: string) =>
      String.fromCodePoint(Number(code)),
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) =>
      String.fromCodePoint(parseInt(code, 16)),
    )
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// 【補足】タグ内の属性文字列を「小文字の属性名 → デコード済みの値」の Map にする。
// 同名属性が重複した場合はブラウザと同じく最初のものを採用する。
function attributes(source: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const match of source.matchAll(ATTRIBUTE)) {
    const name = match[1].toLowerCase();
    if (!result.has(name))
      result.set(name, decode(match[2] ?? match[3] ?? match[4] ?? ''));
  }
  return result;
}

// 【補足】value 属性の無い <input type="range"> の初期値を、ブラウザと同じく min と max の中間値として求める
// （min 既定 0、max 既定 100。数値でない値や max < min の場合は、それぞれ 0 / max(min, 100) に補正する近似）。
function rangeDefault(attrs: Map<string, string>): string {
  const min = Number(attrs.get('min') ?? 0);
  const max = Number(attrs.get('max') ?? 100);
  const low = Number.isFinite(min) ? min : 0;
  const high = Number.isFinite(max) && max >= low ? max : Math.max(low, 100);
  return String(low + (high - low) / 2);
}

// 【補足】readMarkup() の解析結果。ids は全要素 ID、controls は入力系要素（input/select/textarea）の ID、
// inputs は各コントロールの初期値、problem は最初に見つかった規則違反（モデル向けの説明文）。
interface Markup {
  ids: Set<string>;
  controls: Set<string>;
  inputs: InputValues;
  problem?: string;
}

/**
 * Approximates the browser's view of generated markup without a DOM: element
 * IDs, the form controls and their initial values. It flags the markup rules
 * the browser surface enforces, so the model hears about them before display.
 *
 * 日本語
 * DOM を使わずに、生成されたマークアップをブラウザから見た姿に近い形で読み取る（要素 ID、フォームコントロールとその初期値）。
 * ブラウザ側の描画面（src/app/surface.ts の ViewSurface）が強制するマークアップ規則に違反していないかも調べ、
 * 表示する前にモデルへ問題を伝えられるようにする。
 * 【補足】処理は TAG 正規表現でタグを順に走査する簡易パーサー（状態機械）:
 *   - <textarea> の内側は中身をそのままテキストとして扱い、</textarea> で初期値を確定する
 *   - <select> 内の <option> を集め、selected 付きがあればそれ、無ければ先頭の option を初期値にする
 *   - <input> は type ごとの既定値（checkbox/radio は "on"、range は中間値、他は空文字）を補う
 *   - problem には ??=（未設定のときだけ代入）で「最初の」違反だけを残す
 */
export function readMarkup(html: string): Markup {
  const ids = new Set<string>();
  const controls = new Set<string>();
  const inputs: InputValues = {};
  let problem: string | undefined;
  let select: { id: string; first?: string; selected?: string } | undefined;
  let option: { value?: string; selected: boolean; text: string } | undefined;
  let textarea: { id: string; start: number } | undefined;
  // 【補足】開いている <option> を閉じて、その値（value 属性、無ければ表示テキスト）を select に反映する。
  const closeOption = () => {
    if (!select || !option) return;
    const value = option.value ?? option.text.trim();
    select.first ??= value;
    if (option.selected) select.selected = value;
    option = undefined;
  };
  for (const match of html.matchAll(TAG)) {
    const closing = match[1] === '/';
    const tag = match[2].toLowerCase();
    if (textarea) {
      if (closing && tag === 'textarea') {
        inputs[textarea.id] = {
          value: decode(html.slice(textarea.start, match.index)),
          checked: false,
        };
        textarea = undefined;
      }
      continue;
    }
    if (closing) {
      if (tag === 'option') closeOption();
      if (tag === 'select' && select) {
        closeOption();
        inputs[select.id] = {
          value: select.selected ?? select.first ?? '',
          checked: false,
        };
        select = undefined;
      }
      continue;
    }
    const attrs = attributes(match[3]);
    const id = attrs.get('id');
    if (id !== undefined) {
      if (!ID.test(id)) {
        problem ??= `Element ID "${id.slice(0, 64)}" must start with an ASCII letter and use only letters, digits, "_" or "-".`;
      } else if (ids.has(id)) {
        problem ??= `Element ID "${id}" is used more than once.`;
      }
      ids.add(id);
    }
    if (tag === 'option') {
      closeOption();
      option = {
        value: attrs.get('value'),
        selected: attrs.has('selected'),
        text: '',
      };
      // 【補足】option の表示テキストは、開始タグの直後から次の "<" までとみなす。
      const end = (match.index ?? 0) + match[0].length;
      const next = html.indexOf('<', end);
      option.text = decode(html.slice(end, next < 0 ? undefined : next));
      continue;
    }
    if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') continue;
    if (!id) {
      problem ??= `Every <${tag}> needs a unique id.`;
      continue;
    }
    controls.add(id);
    if (tag === 'select') {
      if (attrs.has('multiple'))
        problem ??= `<select id="${id}"> cannot use multiple.`;
      select = { id };
    } else if (tag === 'textarea') {
      textarea = { id, start: (match.index ?? 0) + match[0].length };
    } else {
      const type = (attrs.get('type') ?? 'text').toLowerCase();
      if (!INPUT_TYPES.has(type)) {
        problem ??= `<input id="${id}"> uses unsupported type "${type}"; use text, number, range, checkbox or radio.`;
      }
      const value =
        attrs.get('value') ??
        (type === 'checkbox' || type === 'radio'
          ? 'on'
          : type === 'range'
            ? rangeDefault(attrs)
            : '');
      inputs[id] = { value, checked: attrs.has('checked') };
    }
  }
  return { ids, controls, inputs, problem };
}

// 【補足】QuickJS モジュールを 1 回だけ読み込む。??= により未読み込みのときだけ Promise を作る。
// 読み込みが失敗したらキャッシュを捨て（undefined に戻す）、次回の呼び出しで再試行できるようにする。
function loadModule(): Promise<QuickJSWASMModule> {
  modulePromise ??= newQuickJSWASMModuleFromVariant(variant).catch(
    (error: unknown) => {
      modulePromise = undefined;
      throw error;
    },
  );
  return modulePromise;
}

// 【補足】初期化で出たパッチ（ui.text / ui.html / ui.value による更新要求）を順に検証する。
// - 存在しない ID を更新しようとしていないか
// - ui.value の対象が入力系要素か
// - ui.html で差し込む断片自体が規則を守っているか。守っていれば、その中の ID/コントロールを以後のパッチの対象として追加する
//   （同じ初期化の中で「html で作った要素を後から text で更新する」ケースに対応するため）
function checkPatches(patches: UiPatch[], markup: Markup): string | undefined {
  for (const patch of patches) {
    if (!markup.ids.has(patch.id)) {
      return `The initial calculation updates "#${patch.id}", but no element has that id.`;
    }
    if (patch.kind === 'value' && !markup.controls.has(patch.id)) {
      return `ui.value("${patch.id}", …) targets an element that is not an input, select or textarea.`;
    }
    if (patch.kind === 'html') {
      const inner = readMarkup(patch.value);
      if (inner.problem) return inner.problem;
      for (const id of inner.ids) markup.ids.add(id);
      for (const id of inner.controls) markup.controls.add(id);
    }
  }
  return undefined;
}

/**
 * Runs the generated script's initialization in the same bounded interpreter
 * the view uses, with a stand-in `ui` and the markup's initial input values.
 * Source gets no host access here either. Returns a model-facing problem, or
 * undefined when the view should start. Runtime failures that only appear
 * after user input are not detected.
 *
 * 日本語
 * 生成スクリプトの初期化処理を、表示時と同じ制限付きインタープリター（QuickJS）で、代用の `ui` と
 * マークアップの初期入力値を使って実行する。ここでもソースにはホストへのアクセス権を与えない。
 * モデル向けの問題説明を返すか、表示を始めてよい場合は undefined を返す。
 * ユーザー入力の後にだけ現れる実行時エラーは検出しない。
 * 【補足】呼び出し元は src/mcp.ts の generated_ui_show ハンドラー。毎回新しい UiRuntime を作り、finally で必ず破棄する。
 */
export async function checkDocument(
  input: ShowInput,
): Promise<string | undefined> {
  const markup = readMarkup(input.html);
  if (markup.problem) return markup.problem;
  let module: QuickJSWASMModule;
  try {
    module = await loadModule();
  } catch {
    // The view runtime still validates at display time.
    // （WASM が読めない環境でも、表示時にブラウザ側のランタイムが改めて検証するので、ここでは素通しする）
    return undefined;
  }
  const runtime = new UiRuntime(module);
  try {
    const { patches } = runtime.initialize(input.javascript, markup.inputs);
    return checkPatches(patches, markup);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    runtime.dispose();
  }
}
