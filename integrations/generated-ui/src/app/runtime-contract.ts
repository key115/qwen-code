/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: App のメインスレッド（controller.ts / main.ts）・Web Worker（worker.ts）・
// QuickJS ランタイム（runtime.ts）の間でやり取りするデータの型と上限値を定義する「契約」ファイル。
// やり取りの流れ:
//   main スレッド（ViewController）--UiWorkerRequest（init / event）--> Worker --> UiRuntime（QuickJS で生成 JS を実行）
//   main スレッド <--UiWorkerResponse（patches / state / effect / error）-- Worker
// Worker との通信は postMessage（構造化複製されるメッセージ）なので、型はプレーンなデータのみで構成している。

/** Serialized UTF-8 size of one card's saved state. （1 枚のカードの保存状態を JSON 化した際の UTF-8 バイト数上限） */
export const MAX_STATE_BYTES = 16 * 1024;

/** UTF-8 size of the text one click can copy or download. （1 回のクリックでコピー/ダウンロードできるテキストの UTF-8 バイト数上限） */
export const MAX_COPY_BYTES = 16 * 1024;
// 【補足】上の JSDoc はコピー用（16 KiB）。ダウンロードは 64 KiB、ファイル名は 100 文字までに別途制限する。
export const MAX_DOWNLOAD_BYTES = 64 * 1024;
export const MAX_FILENAME_LENGTH = 100;
/** Text types a card can download, with the extension the host gives each. （カードがダウンロードできるテキストの MIME タイプと、ホストが付ける拡張子の対応表） */
export const DOWNLOAD_TYPES: Readonly<Record<string, string>> = {
  'text/csv': '.csv',
  'text/plain': '.txt',
  'application/json': '.json',
  'text/markdown': '.md',
};

// 【補足】kind フィールドで種類を区別する「判別可能なユニオン型（discriminated union）」。
// Java の sealed interface + record に近く、kind === 'copy' と判定すれば TypeScript が自動的に型を絞り込む。
/** What a click asks the host to do with the card's current values. （クリックがホストに依頼する、カードの現在値に対する操作） */
export type UiEffect =
  | { kind: 'copy'; text: string }
  | { kind: 'download'; filename: string; mimeType: string; text: string };

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

// 【補足】Worker から届いた effect が本当に UiEffect の形・上限を満たすかを実行時に検証する型ガード関数。
// 戻り値型 `value is UiEffect` は「true を返したら呼び出し側で value を UiEffect として扱ってよい」という宣言。
// 余計なキーが混ざっていないこと（キー数の一致）・文字列が空でないこと・サイズ上限・許可された MIME タイプかを確認する。
// 呼び出し元: controller.ts の ViewController.receive() 内のメッセージ処理。
export function isUiEffect(value: unknown): value is UiEffect {
  if (!value || typeof value !== 'object') return false;
  const effect = value as Record<string, unknown>;
  const { text } = effect;
  if (typeof text !== 'string' || !text) return false;
  if (effect['kind'] === 'copy')
    return (
      Object.keys(effect).length === 2 && utf8Bytes(text) <= MAX_COPY_BYTES
    );
  const { filename, mimeType } = effect;
  return (
    effect['kind'] === 'download' &&
    Object.keys(effect).length === 4 &&
    typeof filename === 'string' &&
    filename.length > 0 &&
    filename.length <= MAX_FILENAME_LENGTH &&
    typeof mimeType === 'string' &&
    Object.hasOwn(DOWNLOAD_TYPES, mimeType) &&
    utf8Bytes(text) <= MAX_DOWNLOAD_BYTES
  );
}

// 【補足】入力コントロールのスナップショット。キーは要素 ID、値は { 文字列の value, チェック状態 }。
// 数値入力でも value は文字列なので、生成 JS 側で明示的に数値変換する必要がある。
export type InputValues = Record<string, { value: string; checked: boolean }>;

// 【補足】iframe 内で発生したユーザー操作を、ブラウザのイベントオブジェクトではなく最小限のデータとして表したもの。
// 生成 JS のハンドラー（ui.on で登録）にはこの形で渡される。
export interface UiEvent {
  id: string;
  type: 'input' | 'change' | 'click';
  value: string;
  checked: boolean;
}

// 【補足】生成 JS が要求する画面更新 1 件。kind は ui.text / ui.html / ui.value のどれによる更新かを表し、
// 実際の DOM への反映は surface.ts の ViewSurface.apply() が検証付きで行う。
export interface UiPatch {
  kind: 'text' | 'html' | 'value';
  id: string;
  value: string;
}

// 【補足】メインスレッド → Worker の要求。init は最初に 1 回だけ（生成 JS・初期入力・保存状態を渡す）、
// event はユーザー操作ごと。sequence は要求の通し番号で、応答との対応付けと古い応答の破棄に使う。
export type UiWorkerRequest =
  | {
      type: 'init';
      sequence: number;
      javascript: string;
      inputs: InputValues;
      /** The card's saved state as JSON text, or null when none is saved. （カードの保存状態の JSON 文字列。保存が無ければ null） */
      state: string | null;
    }
  | { type: 'event'; sequence: number; event: UiEvent; inputs: InputValues };

// 【補足】Worker → メインスレッドの応答。成功時は patches と実行結果の種類
// （initialized = 初期化完了 / handled = ハンドラーが実行された / unhandled = 該当ハンドラーが無かった）、
// 失敗時は { sequence, error } のみ。error を返した Worker は自ら終了する（worker.ts 参照）。
export type UiWorkerResponse =
  | {
      sequence: number;
      patches: UiPatch[];
      execution: 'initialized' | 'handled' | 'unhandled';
      /** JSON text of the state the round set, when it called ui.state.set. （このラウンドで ui.state.set が呼ばれた場合、設定された状態の JSON 文字列） */
      state?: string;
      /** The copy or download the round's click handler asked for. （このラウンドのクリックハンドラーが要求したコピー/ダウンロード） */
      effect?: UiEffect;
    }
  | { sequence: number; error: string };
