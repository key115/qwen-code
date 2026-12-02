/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: `qwen memory import --apply` をローカル CLI から実行するときに、
// 1 回限りの Config（設定・認証済みのコア設定オブジェクト）を組み立て、それを使って
// MemoryImportService（./service.ts）を生成するファクトリ。
// 呼び出し元は packages/cli/src/commands/memory.ts のハンドラー（--apply 指定時のみ動的 import される。
// プレビューのみの場合は認証やモデル呼び出しが不要なので、このモジュール自体を読み込まない）。
// サーバー（daemon）経由の経路は packages/cli/src/serve/memory-import.ts が別途サービスを組み立てる。
// 処理の流れ:
//   1. settings を読み込み、非対話・チャット記録なし・LSP 無効の Config を作る
//   2. 信頼済みフォルダーかつ managed memory 有効かを確認
//   3. 認証方式を解決し、enforcedType（強制された認証方式）と一致するか検証してから refreshAuth
//   4. LLM でメモリー案を作る propose 関数を注入した MemoryImportService を返す
import { randomUUID } from 'node:crypto';
import { proposeMemoryImport } from '@qwen-code/qwen-code-core/memory/import-model.js';
import { validateAuthMethod } from '../config/auth.js';
import { loadCliConfig, type CliArgs } from '../config/config.js';
import { loadSettings } from '../config/settings.js';
import { getSeparatedHookSettings } from '../config/hook-approvals.js';
import { getAuthTypeFromEnv } from '../utils/modelConfigUtils.js';
import { MemoryImportService } from './service.js';

// 【補足】ローカル CLI 用の MemoryImportService を生成する。失敗時（未信頼・未認証・認証方式不一致）は
// 例外を投げ、memory.ts のコマンドハンドラー経由で CLI のエラーとして表示される。
export async function createLocalMemoryImportService(): Promise<MemoryImportService> {
  const settings = loadSettings(process.cwd());
  // 【補足】loadCliConfig は本来 yargs でパースした CLI 引数を受け取る。ここでは必要最小限の
  // 引数オブジェクトを手組みし、`as unknown as CliArgs` で型を強制している（TypeScript の二段キャスト。
  // 互換性のない型同士は一度 unknown を経由しないとキャストできない）。
  // sessionId は毎回新しい UUID、chatRecording: false でこの実行は会話履歴に残さない。
  // 位置引数の undefined は順に overrideExtensions / disabledSkillNamesProvider / sessionMcpServers /
  // settingsWatcher、false は throwOnSessionIdConflict（いずれも loadCliConfig の任意パラメーター）。
  // hook 設定だけは getSeparatedHookSettings() で出所別に渡す。最後の { lspDisabled: true } は
  // hostPolicy 引数で、LSP（Language Server Protocol）起動を抑止する。
  const config = await loadCliConfig(
    settings.merged,
    {
      _: [],
      $0: 'qwen',
      sessionId: randomUUID(),
      chatRecording: false,
      debug: false,
      interactive: false,
    } as unknown as CliArgs,
    process.cwd(),
    undefined,
    getSeparatedHookSettings(settings),
    undefined,
    undefined,
    undefined,
    false,
    // This Config exists for one memory-import run and never uses LSP.
    // この Config は 1 回のメモリーインポート実行のためだけに存在し、LSP は一切使わない。
    { lspDisabled: true },
  );
  // 【補足】メモリーは信頼済みワークスペースにのみ書き込む（セキュリティ境界）。managed memory
  // （自動管理されるメモリー機能）が無効な設定ではインポート先がないため拒否する。
  if (!config.isTrustedFolder() || !config.isManagedMemoryAvailable())
    throw new Error(
      'Memory import requires a trusted workspace with managed memory enabled.',
    );
  // Resolve through the config the way the canonical headless path does
  // (validateNonInteractiveAuth), never env-first, and enforce the pinned
  // auth type before any model spend.
  //
  // 日本語
  // 正規のヘッドレス（非対話）経路（validateNonInteractiveAuth）と同じく Config を通して認証方式を
  // 解決する。環境変数を最優先にはしない。また、モデル呼び出しでコストが発生する前に、
  // 固定（pin）された認証方式を強制する。
  // 【補足】`??`（Null 合体演算子）で左から順に「現在の Config の認証方式 → settings の
  // selectedType → 環境変数から推定」とフォールバックする。null/undefined のときだけ次に進む。
  // `?.`（オプショナルチェーン）は途中が undefined なら例外にせず undefined を返す。
  const authType =
    config.getModelsConfig().getCurrentAuthType() ??
    settings.merged.security?.auth?.selectedType ??
    getAuthTypeFromEnv();
  if (!authType)
    throw new Error(
      'Configure Qwen model authentication before confirmed import. Offline preview does not require authentication.',
    );
  const enforcedType = settings.merged.security?.auth?.enforcedType;
  if (enforcedType && enforcedType !== authType)
    throw new Error(
      `The configured auth type is ${enforcedType}, but the current auth type is ${authType}. Please re-authenticate with the correct type.`,
    );
  // 【補足】validateAuthMethod は問題があればエラーメッセージ文字列、問題なければ null を返す。
  // その後 refreshAuth でコンテンツ生成クライアント（LLM 接続）を初期化する。
  const invalid = validateAuthMethod(authType, config);
  if (invalid) throw new Error(invalid);
  await config.refreshAuth(authType, true);
  // 【補足】サービスへは 3 つの依存を注入する（依存性注入でテストやサーバー経路と差し替え可能にする）:
  //   - projectRoot: プロジェクトスコープのメモリー書き込み先の基準ディレクトリ
  //   - assertActive: 書き込み直前などに呼ばれ、途中で信頼が外れていたら中断させるガード
  //   - propose: core の proposeMemoryImport() で LLM にメモリー案を生成させる関数（AbortSignal で中断可）
  return new MemoryImportService({
    projectRoot: config.getProjectRoot(),
    assertActive: () => {
      if (!config.isTrustedFolder())
        throw new Error('Workspace is no longer trusted.');
    },
    propose: (input, signal) => proposeMemoryImport(config, input, signal),
  });
}
