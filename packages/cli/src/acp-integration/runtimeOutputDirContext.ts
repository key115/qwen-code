// 【補足】このファイルの役割: 設定 `advanced.runtimeOutputDir`（ランタイム出力先ディレクトリ）を
// 有効にした状態で関数 fn を実行するための薄いラッパー。
// Storage.runWithRuntimeBaseDir()（packages/core/src/config/storage.ts）は AsyncLocalStorage を使い、
// fn の中から呼ばれる非同期処理全体に「出力先ディレクトリ」を暗黙に引き継ぐ（Java の ThreadLocal に近い）。
// すでに固定（pinned）されたコンテキスト内で呼ばれた場合は、上書きせずそのまま fn を実行する。
// 主な呼び出し元: packages/cli/src/acp-integration/acpAgent.ts（セッション処理を実行時ディレクトリ付きで包む箇所）。
import { Storage } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../config/settings.js';

export function runWithAcpRuntimeOutputDir<T>(
  settings: LoadedSettings,
  cwd: string,
  fn: () => T,
): T {
  return Storage.runWithRuntimeBaseDir(
    settings.merged.advanced?.runtimeOutputDir,
    cwd,
    fn,
  );
}
