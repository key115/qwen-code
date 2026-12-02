/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自セッションがピアメッセージング用の受信箱アドレスを持たないとき、
// 「なぜ他セッションと通信できないか」をモデル向けに説明する短い理由文を作る。
// 呼び出し元: packages/core/src/tools/list-agents.ts と packages/core/src/tools/send-message.ts
// （ツール結果のメッセージ文中に埋め込まれる）。

/** Describe only what a missing own peer identity establishes. （自分のピア識別情報が無いという事実から確実に言えることだけを説明する。） */
// 【補足】`config` は Config 全体ではなく `isSafeMode` メソッドだけを持つ構造的型（structural typing）。
// Java のように明示的な implements がなくても、形が合えば Config をそのまま渡せる。
// `isSafeMode?.()` はメソッドが存在する場合だけ呼ぶオプショナル呼び出し。
// セーフモードなら原因を断定できるが、そうでなければ「アドレスが公開されていない」という事実だけを述べる
// 【推測】設定でオフなのか起動失敗なのかは、ここからは判別できないため。
export function peerMessagingOffReason(config: {
  isSafeMode?(): boolean;
}): string {
  if (config.isSafeMode?.()) {
    return '--safe-mode (or QWEN_CODE_SAFE_MODE) disables peer messaging, and agents.crossSessionMessaging may also be off';
  }
  return 'this session publishes no peer inbox address';
}
