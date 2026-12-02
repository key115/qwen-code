/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import {
  useReportedArtifactRegistration,
  type RegistrationErrorTranslator,
} from '../hooks/useReportedArtifactRegistration';

// 【補足】このファイルの役割: 実処理は hooks/useReportedArtifactRegistration.ts の
// useReportedArtifactRegistration() にあり、このコンポーネントはそのフックを
// 「React ツリー上の任意の位置（provider の内側）」で呼ぶためだけのラッパーで、何も描画しない（null を返す）。
// 呼び出し元: client/App.tsx、components/ChatPane.tsx、components/artifacts/SubagentDetail.tsx。

/**
 * Registers the files slash commands reported writing with the session
 * artifact store. Rendered inside the shell's portal-root provider so the
 * failure toast is scoped to this shell: App calls useSessionArtifacts in
 * its own body, above the provider it returns, so the registration cannot
 * ride along inside that hook without reading an unpopulated context.
 *
 * Mounted once per session consumer: App for the main session, ChatPane for
 * split panes and side tasks, SubagentDetailContent for subagent sessions —
 * each of those runs under its own DaemonSessionProvider, so a single mount
 * in App would leave their reported artifacts unregistered.
 *
 * 日本語
 * スラッシュコマンドが「書き込んだ」と報告したファイルを、セッションの成果物（artifact）ストアに登録する。
 * シェルのポータルルート提供コンポーネント（provider）の内側で描画されるので、失敗時のトーストは
 * このシェルの範囲に限定される。App は自身の関数本体で useSessionArtifacts を呼んでおり、
 * それは App が返す provider よりも上の位置にあたる。そのため登録処理をそのフックの中に
 * 同乗させると、まだ値の入っていない context を読むことになってしまう。
 *
 * セッションの利用者ごとに 1 回マウントされる: メインセッションは App、分割ペインとサイドタスクは
 * ChatPane、サブエージェントのセッションは SubagentDetailContent。それぞれが独自の
 * DaemonSessionProvider の配下で動くため、App に 1 つだけマウントしたのでは、
 * それらが報告した成果物が未登録のまま残ってしまう。
 *
 * 【補足】引数: registered=登録済み成果物一覧、hydrated=成果物カタログの読み込み完了フラグ
 * （完了前に登録すると他のブラウザクライアントの既存成果物を横取りしうるため待つ）、
 * refresh=一覧の再取得、translateError=エラートースト用の翻訳関数（任意）。
 */
export function ReportedArtifactRegistration({
  registered,
  hydrated,
  refresh,
  translateError,
}: {
  registered: readonly DaemonSessionArtifact[];
  hydrated: boolean;
  refresh: () => Promise<void>;
  translateError?: RegistrationErrorTranslator;
}) {
  useReportedArtifactRegistration(
    registered,
    hydrated,
    refresh,
    translateError,
  );
  return null;
}
