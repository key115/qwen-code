/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ヘッドレス（画面を持たない）端末エミュレータ `@xterm/headless` を
// 遅延（動的 import）で読み込み、モジュールの形を検証して返すローダー。
// 主な呼び出し元: packages/core/src/services/shellExecutionService.ts（PTY 出力を仮想端末に流して
// 画面内容を復元する）、packages/core/src/services/web-terminal-registry.ts。
// 起動時に毎回 xterm を読み込まないよう、必要になった時点で一度だけ読み込む設計【推測】。

// 【補足】`import type` は型情報だけを取り込み、コンパイル後の JS には残らない（実行時ロードを伴わない）。
// 実体は下の loadXtermHeadless() 内の動的 import で取得する。
import type { Terminal } from '@xterm/headless';

// 【補足】呼び出し側が必要とするモジュールの最小形。`typeof Terminal` は「Terminal クラスそのもの
// （コンストラクタ）」の型で、Java でいう Class<Terminal> に近い。
export type XtermHeadlessModule = {
  Terminal: typeof Terminal;
};

// 【補足】読み込み結果の Promise をモジュールスコープでキャッシュする（プロセス内で 1 回だけ import）。
// Promise 自体を保持するので、並行して複数回呼ばれても import は 1 回で済む。
let xtermHeadlessModulePromise: Promise<XtermHeadlessModule> | undefined;

// 【補足】型ガード（戻り値型 `candidate is XtermHeadlessModule`）。true を返すと TypeScript が
// 以降の分岐で candidate を XtermHeadlessModule として扱う。Terminal が関数（クラス）かを実行時に確認する。
function isXtermHeadlessModule(
  candidate: Partial<XtermHeadlessModule> | undefined,
): candidate is XtermHeadlessModule {
  return (
    candidate !== undefined &&
    'Terminal' in candidate &&
    typeof candidate.Terminal === 'function'
  );
}

// 【補足】`@xterm/headless` を読み込んで返す。`??=` は「未設定（null/undefined）のときだけ代入」。
// 処理手順:
//   1. ESM の名前付きエクスポートとして Terminal が見えればそれを使う。
//   2. 見えなければ CommonJS 由来の `default` エクスポート側を確認する
//      （バンドル方法や Node の CJS 相互運用によって形が変わるため）。
//   3. どちらにも Terminal が無ければエラーにする。
// 【注意】失敗した Promise もキャッシュに残るため、一度失敗すると以降の呼び出しも同じエラーで reject される。
export function loadXtermHeadless(): Promise<XtermHeadlessModule> {
  xtermHeadlessModulePromise ??= import('@xterm/headless').then((module) => {
    const imported = module as unknown as Partial<XtermHeadlessModule> & {
      default?: XtermHeadlessModule;
    };
    const candidate = isXtermHeadlessModule(imported)
      ? imported
      : 'default' in imported
        ? imported.default
        : undefined;
    if (!isXtermHeadlessModule(candidate)) {
      throw new Error('@xterm/headless module does not match the expected API');
    }
    return candidate;
  });
  return xtermHeadlessModulePromise;
}
