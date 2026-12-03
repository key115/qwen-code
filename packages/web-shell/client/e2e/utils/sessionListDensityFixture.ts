import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { createWebShellDaemonScenario } from './mockDaemon';

// 【補足】このファイルの役割: サイドバーのセッション一覧の「行の詰まり具合（density）」を
// 検証するための共通フィクスチャ。長い中国語タイトルと PR 番号付きのセッション 1 件だけを持つ
// モックデーモンのシナリオを作る。
// 呼び出し元: e2e/web-shell.session-list.mobile.spec.ts（モバイル幅での一覧表示の挙動）と
// e2e/visuals/mobile-session-list.spec.ts（スクリーンショット比較）。
// 両方が同じデータを使うことで、機能テストと見た目のベースラインが食い違わないようにしている。

// 【補足】省略表示（ellipsis）や折り返しを確かめるための、幅を取る長い CJK タイトル。
// テスト側はこの文字列で行を特定する。
export const LONG_SESSION_TITLE = '优化 iPhone 会话列表标题与拉取请求审阅流程';

// 【補足】シナリオを生成して返す。sessions を明示的に渡すことで、既定の
// 「現在のセッション + previous-session」の 2 件ではなく、この 1 件だけが一覧に出る。
export function createSessionListDensityScenario() {
  const workspaceCwd = '/tmp/qwen-web-shell-mobile-sidebar';
  const sessions: DaemonSessionSummary[] = [
    {
      sessionId: 'density-long-title',
      workspaceCwd,
      createdAt: '2026-07-03T00:00:00.000Z',
      updatedAt: '2026-07-03T00:00:00.000Z',
      displayName: LONG_SESSION_TITLE,
      clientCount: 1,
      hasActivePrompt: false,
      // 【補足】セッションに紐づく PR。一覧行に PR バッジが並んでも幅が崩れないかを見る。
      prs: [
        {
          number: 52484,
          state: 'open',
          url: 'https://github.com/QwenLM/qwen-code/pull/52484',
        },
      ],
    },
  ];
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'density-long-title',
    displayName: LONG_SESSION_TITLE,
    sessions,
  });
  // 【補足】デーモンが対応機能として広告する feature フラグを追加する。Web Shell は
  // capabilities.features を見て、グループ分け・アーカイブ等の行メニュー項目を出し分ける。
  // これらを有効にして、行に操作 UI が全部載った最も詰まった状態で表示を検証する【推測】。
  scenario.capabilities.features.push(
    'session_organization',
    'session_archive',
    'session_archive_idle_guard',
  );
  return scenario;
}
