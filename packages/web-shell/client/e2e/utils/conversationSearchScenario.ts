import { expect, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './mockDaemon';

// 【補足】このファイルの役割: 会話内検索（conversation search）とメッセージナビゲーションの
// E2E テスト用に、多数のメッセージを持つセッションをモックデーモン上に用意してページを開くヘルパー。
// web-shell.conversation-search.spec.ts と web-shell.message-navigation.spec.ts から呼ばれる。
// history=true のときは、読み込み時には末尾 12 件だけを返し、それより古いメッセージは
// /transcript（ページ分割取得）と /turn-index（ターン目次）のモック API から取得させる。

// 【補足】デーモンの SSE イベント（session_update）形式のメッセージを 1 件作る。
// 奇数番号はエージェント、偶数番号はユーザーのメッセージ。recordId は「record-番号」。
// `as const` はリテラル型（1 や 'session_update'）として固定し、型の拡大を防ぐ。
function message(record: number, text: string) {
  return {
    v: 1 as const,
    id: record + 10,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate:
          record % 2 ? 'agent_message_chunk' : 'user_message_chunk',
        content: { type: 'text', text },
        _meta: {
          'qwen.session.recordId': `record-${record}`,
          qwenTranscript: { sourceRecordIds: [`record-${record}`] },
        },
      },
    },
  };
}

// 【補足】引数 options:
//   count（メッセージ数、既定 40）/ history（古い履歴をページ分割で取得させる）/ theme / language /
//   externalNavigation（message-navigation-harness.html 経由で開き、ホスト API から操作する）/
//   timeline（タイムライン表示）。
// 戻り値の anchors には、/transcript に atRecordId 付きで要求された（＝特定メッセージへジャンプした）
// recordId が順に記録され、spec がジャンプ先の正しさを検証する。
export async function setupConversationSearch(
  page: Page,
  baseURL: string | undefined,
  options: {
    count?: number;
    history?: boolean;
    theme?: string;
    language?: string;
    externalNavigation?: boolean;
    timeline?: boolean;
  } = {},
) {
  // 【補足】4 番目（index 3）に検索用の一意な文字列、最後に中国語＋コードブロックを含む
  // メッセージを置き、古い履歴内のヒットと多言語・コード内のヒットを検証できるようにする。
  const count = options.count ?? 40;
  const all = Array.from({ length: count }, (_, index) =>
    message(
      index,
      index === 3
        ? 'Archived UNIQUE-NEEDLE answer.'
        : index === count - 1
          ? '当前答复：中文检索\n\n```ts\nconst sampleNeedle = 42;\n```'
          : `Synthetic message ${index}`,
    ),
  );
  const live = options.history ? all.slice(-12) : all;
  const scenario = createWebShellDaemonScenario({
    sessionId: 'search-fixture',
    events: live,
  });
  // 【補足】history 時は、ターン移動とトランスクリプトのページ分割に対応したデーモンだと
  // capabilities で宣言し、Web Shell が下記のモック API を使うようにする。
  if (options.history)
    scenario.capabilities.features.push(
      'session_turn_navigation',
      'session_transcript_pagination',
    );
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const anchors: string[] = [];
  // 【補足】mockDaemon の既定ルートより後に登録するので、こちらが優先される
  // （Playwright は後に登録したルートから照合する）。扱わない要求は route.fallback() で既定に回す。
  await page.route(`${baseURL}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/workspace/models'))
      return route.fulfill({ json: { models: [] } });
    if (!options.history) return route.fallback();
    // 【補足】セッション読み込み/再開: 末尾 live 件だけを返し、historyHasMore=true で
    // それより古い履歴があることを知らせる。
    if (/\/session\/[^/]+\/(load|resume)$/.test(url.pathname)) {
      return route.fulfill({
        json: {
          sessionId: scenario.sessionId,
          workspaceCwd: scenario.workspaceCwd,
          attached: true,
          createdAt: new Date().toISOString(),
          hasActivePrompt: false,
          clientId: scenario.clientId,
          state: scenario.state,
          compactedReplay: live,
          liveJournal: [],
          lastEventId: count + 60,
          historyHasMore: true,
          historyAnchorRecordId: `record-${count - live.length}`,
        },
      });
    }
    // 【補足】ターン目次: 2 メッセージ（ユーザー＋エージェント）で 1 ターン。start 指定時は
    // snapshot 必須という実デーモンの制約も再現し、limit 件分のターンを返す。
    if (url.pathname.endsWith('/turn-index')) {
      if (url.searchParams.has('start') && !url.searchParams.has('snapshot')) {
        return route.fulfill({
          status: 400,
          json: { error: '`start` requires `snapshot`' },
        });
      }
      const totalTurns = count / 2;
      const limit = Number(url.searchParams.get('limit'));
      const start = Number(
        url.searchParams.get('start') ?? Math.max(0, totalTurns - limit),
      );
      return route.fulfill({
        json: {
          v: 1,
          sessionId: scenario.sessionId,
          snapshot: 'search-snapshot',
          totalTurns,
          start,
          turns: Array.from(
            { length: Math.min(limit, totalTurns - start) },
            (_, index) => ({
              ordinal: start + index,
              turnId: `record-${2 * (start + index)}`,
              kind: 'prompt',
              label: `Synthetic turn ${start + index}`,
            }),
          ),
        },
      });
    }
    // 【補足】トランスクリプトのページ分割取得（1 ページ 8 件）。基準位置は
    // atRecordId / beforeRecordId / afterRecordId / cursor（"before:N" か "after:N"）の末尾の数値。
    // before 方向なら基準の手前 8 件、それ以外は基準（after なら次）から 8 件を返し、
    // 続きがあれば nextCursor を付ける。atRecordId 指定時はジャンプ先として targetRecordId を返す。
    if (url.pathname.endsWith('/transcript')) {
      const at = url.searchParams.get('atRecordId');
      const before = url.searchParams.get('beforeRecordId');
      const after = url.searchParams.get('afterRecordId');
      const cursor = url.searchParams.get('cursor');
      const backward = !!before || !!cursor?.startsWith('before:');
      const boundary = Number(
        (at ?? before ?? after ?? cursor)?.split(/[-:]/).at(-1),
      );
      const start = backward
        ? Math.max(0, boundary - 8)
        : boundary + (after ? 1 : 0);
      const end = backward ? boundary : Math.min(count, start + 8);
      const hasMore = backward ? start > 0 : end < count;
      if (at) anchors.push(at);
      return route.fulfill({
        json: {
          v: 1,
          sessionId: scenario.sessionId,
          events: all.slice(start, end),
          hasMore,
          ...(hasMore
            ? { nextCursor: backward ? `before:${start}` : `after:${end}` }
            : {}),
          ...(at ? { targetRecordId: at, hasOlder: start > 0 } : {}),
        },
      });
    }
    return route.fallback();
  });
  // 【補足】通常は /session/<id> を、externalNavigation 時はハーネスページを開く。
  // その後 SSE 接続を待ち、リプレイ完了イベントを送ってメッセージ一覧が表示されるのを確認する。
  await page.goto(
    `${options.externalNavigation ? '/e2e/message-navigation-harness.html?sessionId=' : '/session/'}${scenario.sessionId}${options.externalNavigation ? '&' : '?'}timeline=${options.timeline ?? false}&theme=${options.theme ?? 'light'}&language=${options.language ?? 'en'}`,
  );
  await daemon.sse.waitForConnection(scenario.sessionId, { timeout: 30_000 });
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: live.length,
    }),
  );
  await expect(page.locator('[data-web-shell-message-list]')).toBeVisible();
  return { anchors };
}
