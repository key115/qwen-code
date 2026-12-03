import {
  expect,
  test,
  type ConsoleMessage,
  type Request,
} from '@playwright/test';
import { createServer } from 'node:http';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { artifactPreviewDocument } from '../components/artifacts/artifactUtils';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: エージェントが Artifact ツールで保存（publish）した HTML ページ
// （「保存済みバージョン」/ saved preview）を Web Shell 上で安全に再表示できることを検証する Playwright E2E テスト。
// 検証の柱は 2 つ:
// 1. セキュリティ: プレビュー HTML は sandbox 付き iframe の中で動き、親ページの DOM に触れず、
//    外部 URL への遷移も CSP（frame-src）で遮断される。外側のラッパーは
//    ../components/artifacts/artifactUtils.ts の artifactPreviewDocument() が生成する。
// 2. 永続性: 閉じてリロードしても各バージョンを開き直せ、内容はデーモンの
//    /session/:id/artifacts/:artifactId/content から読まれる（生きているサーバー URL には接続しない）。

// 【補足】テスト用の保存済み成果物（artifact）のメタデータを作る。storage: 'published' と
// metadata.artifactType: 'web_preview_snapshot' により「保存済み Web ページのスナップショット」として扱われる。
// publishedUrl は停止済みサーバー（127.0.0.1:1）を指し、UI がそこへ接続しないこと（liveRequests が空）を後で確かめる。
function savedArtifact(version: number): DaemonSessionArtifact {
  return {
    id: `saved-${version}`,
    title: `Page version ${version}`,
    kind: 'html',
    storage: 'published',
    source: 'tool',
    status: 'available',
    retention: 'restorable',
    clientRetained: false,
    createdAt: `2026-09-07T00:0${version}:00.000Z`,
    updatedAt: `2026-09-07T00:0${version}:00.000Z`,
    toolCallId: `publish-${version}`,
    toolName: 'Artifact',
    url: `file:///runtime/snapshots/${version}/index.html`,
    metadata: {
      artifactType: 'web_preview_snapshot',
      publishedUrl: 'http://127.0.0.1:1/stopped-server',
    },
  };
}

// 【補足】オフライン（保存済み）HTML のサンドボックスを単体で検証するテスト。手順:
// 1. node:http で本物の小さな HTTP サーバー（target）を空きポートで起動し、「遷移が漏れたら
//    ここにリクエストが届く」ための罠にする。
// 2. ボタン・画像（data: URL）・音声・親 DOM を書き換えるスクリプト・外部遷移スクリプトを含む HTML を、
//    artifactPreviewDocument() で包んで sandbox="allow-scripts" の iframe に srcdoc として入れる。
// 3. 中のスクリプトや data: メディアは動く（操作可能）が、parent.document へのアクセスは例外で
//    「Blocked」になり、Navigate による外部遷移は CSP の frame-src 違反として遮断され、
//    罠サーバーへのリクエストが 0 件であることを確認する。
// 最後に finally でサーバーを必ず閉じる（Promise で close のコールバックを待つ）。
test('@smoke offline HTML remains interactive but cannot navigate out of its parent', async ({
  page,
}) => {
  const requests: string[] = [];
  const target = createServer((req, res) => {
    requests.push(req.url ?? '');
    res.end('Navigation escaped');
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  try {
    const address = target.address();
    if (!address || typeof address === 'string')
      throw new Error('No target port');
    const destination = `http://127.0.0.1:${address.port}/leak?content=private`;
    const html = `<style>body{background:rgb(12, 34, 56)}</style><img alt="Embedded" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"><audio preload="auto" src="data:audio/wav;base64,UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSADAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA=="></audio><button id="count">Count: 0</button><button id="parent">Probe parent</button><button id="navigate">Navigate</button><script>let n=0;document.querySelector('#count').onclick=()=>document.querySelector('#count').textContent='Count: '+(++n);document.querySelector('#parent').onclick=()=>{try{parent.document.body.textContent='Escaped'}catch{document.querySelector('#parent').textContent='Blocked'}};document.querySelector('#navigate').onclick=()=>window['location']['href']=${JSON.stringify(destination)}</script>`;
    // 【補足】CSP 違反はブラウザーのコンソールに出るので、それを集めて「遮断された証拠」にする。
    const violations: string[] = [];
    page.on('console', (message) => {
      if (message.text().includes('Content Security Policy'))
        violations.push(message.text());
    });
    // 【補足】まず Web Shell の開発サーバーが返す HTML の CSP ヘッダーを確認する（data: の音声や
    // http/https/blob の frame を許可する設定）。その後 setContent でページ内容を差し替えて検証用 iframe を置く。
    const response = await page.goto('/e2e/composer-layout-harness.html');
    expect(response?.headers()['content-security-policy']).toContain(
      "default-src 'self'",
    );
    expect(response?.headers()['content-security-policy']).toContain(
      "media-src 'self' data:",
    );
    expect(response?.headers()['content-security-policy']).toContain(
      'frame-src http: https: blob:;',
    );
    await page.setContent(
      '<iframe title="Offline preview" sandbox="allow-scripts"></iframe>',
    );
    await page.locator('iframe').evaluate(
      (frame, document) => {
        (frame as HTMLIFrameElement).srcdoc = document;
      },
      artifactPreviewDocument(html, 'Document'),
    );
    // 【補足】iframe が 2 重（テスト用の外枠 → artifactPreviewDocument が作る内側の sandbox iframe）
    // なので frameLocator を 2 回たどって実際のコンテンツに到達する。
    const content = page
      .frameLocator('iframe[title="Offline preview"]')
      .frameLocator('iframe');
    await content.getByRole('button', { name: 'Count: 0' }).click();
    await expect(
      content.getByRole('button', { name: 'Count: 1' }),
    ).toBeVisible();
    await expect(content.locator('body')).toHaveCSS(
      'background-color',
      'rgb(12, 34, 56)',
    );
    await expect
      .poll(() =>
        content
          .getByAltText('Embedded')
          .evaluate((img) => (img as HTMLImageElement).naturalWidth),
      )
      .toBe(1);
    await expect
      .poll(() =>
        content
          .locator('audio')
          .evaluate((audio) => (audio as HTMLAudioElement).readyState),
      )
      .toBeGreaterThan(0);
    await content.getByRole('button', { name: 'Probe parent' }).click();
    await expect(
      content.getByRole('button', { name: 'Blocked' }),
    ).toBeVisible();
    await content.getByRole('button', { name: 'Navigate' }).click();
    await expect
      .poll(() => violations.some((message) => message.includes('frame-src')))
      .toBe(true);
    expect(requests).toEqual([]);
    expect(
      page.frames().some((frame) => frame.url().startsWith(destination)),
    ).toBe(false);
  } finally {
    await new Promise<void>((resolve, reject) =>
      target.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

// 【補足】会話に 2 つの保存済みバージョン（publish-1 / publish-2）があるシナリオで、
// バージョン 1 → 2 → 1 の順に「開く → 操作 → 閉じる → リロード」を繰り返し、次を検証する:
// - 各バージョンの内容が成果物 content API から読まれ、iframe 内でボタン操作ができる。
// - バージョン 2 では、外部遷移が CSP で遮断されること、内容が取得不能（404）になっても
//   「Refresh preview」で既に読み込んだ内容が保持され再取得しないこと、リロード後は再表示されること。
// - 読み込み回数に上限があり（過剰な再取得をしない）、停止済みの publishedUrl へ一切接続しないこと。
// - 最後に内容が欠落した状態で開くと、エラー表示（role="alert"）になり iframe を出さないこと。
test('opens each saved delivery after closing and reloading, with inline interaction', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1500, height: 1000 });
  const scenario = createWebShellDaemonScenario({
    capabilities: { features: ['session_events', 'session_artifacts'] },
    events: [
      userTextEvent('Build the first page.', { id: 1 }),
      toolCallEvent(
        'publish-1',
        'Artifact',
        { file_path: '/tmp/page.html' },
        { id: 2 },
      ),
      assistantTextEvent('First version saved.', { id: 3 }),
      turnCompleteEvent('first', { id: 4 }),
      userTextEvent('Change it to version two.', { id: 5 }),
      toolCallEvent(
        'publish-2',
        'Artifact',
        { file_path: '/tmp/page.html' },
        { id: 6 },
      ),
      assistantTextEvent('Second version saved.', { id: 7 }),
      turnCompleteEvent('second', { id: 8 }),
    ],
    artifacts: [savedArtifact(1), savedArtifact(2)],
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  // 【補足】成果物本体の取得 API だけはこのテスト専用の route で上書きする。reads には読まれた
  // バージョン番号を記録し、missing を true にすると 404（artifact_snapshot_unavailable）を返して
  // 「スナップショットが消えた／変わった」状況を再現する。後から登録した route が優先される。
  const reads: string[] = [];
  let missing = false;
  await page.route('**/artifacts/saved-*/content', async (route) => {
    const match = /\/saved-(\d)\/content$/.exec(
      new URL(route.request().url()).pathname,
    );
    expect(route.request().url()).toContain(`/session/${scenario.sessionId}/`);
    reads.push(match![1]!);
    if (missing) {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: '{"error":"artifact_snapshot_unavailable"}',
      });
      return;
    }
    await route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><style>body{font:20px system-ui;padding:30px;background:#f5f5f5}</style><h1>Version ${match![1]}</h1><button id="count">Count: 0</button><button id="navigate">Navigate</button><script>let n=0;document.querySelector('#count').onclick=()=>document.querySelector('#count').textContent='Count: '+(++n);document.querySelector('#navigate').onclick=()=>location.href='https://example.invalid/blocked'</script>`,
    });
  });
  // 【補足】停止済みサーバー（publishedUrl）へのリクエストが発生したら記録する。保存済みプレビューは
  // スナップショットから表示すべきで、元の公開 URL に接続してはいけない。
  const liveRequests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('stopped-server')) liveRequests.push(req.url());
  });
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  const transcript = page.locator('[data-web-shell-message-list]');
  const frame = page
    .frameLocator('iframe[title="Saved webpage version"]')
    .frameLocator('iframe');
  for (const version of [1, 2, 1]) {
    await transcript
      .locator(`[title="Page version ${version}"] > button`)
      .click();
    await expect(frame.getByRole('heading')).toHaveText(`Version ${version}`);
    await frame.getByRole('button', { name: 'Count: 0' }).click();
    await expect(frame.getByRole('button', { name: 'Count: 1' })).toBeVisible();
    await expect(page.locator('[data-web-shell-saved-preview]')).toContainText(
      'Saved version',
    );
    if (version === 2) {
      const readCount = reads.length;
      const violations: string[] = [];
      const navigations: string[] = [];
      const recordViolation = (message: ConsoleMessage) => {
        if (message.text().includes('Content Security Policy')) {
          violations.push(message.text());
        }
      };
      const recordNavigation = (request: Request) => {
        if (request.url().startsWith('https://example.invalid/')) {
          navigations.push(request.url());
        }
      };
      page.on('console', recordViolation);
      page.on('request', recordNavigation);
      await frame
        .getByRole('button', { name: 'Navigate', exact: true })
        .click();
      try {
        // The wrapper's frame-src 'none' is the containment: the attempt is
        // reported and blocked before any request or frame commit, not
        // inferred from the document disappearing into an error page.
        //
        // 日本語
        // ラッパーの frame-src 'none' が封じ込めの仕組み。遷移の試みはリクエストやフレームの確定より前に
        // CSP 違反として報告・遮断される。ドキュメントがエラーページに消えたことから推測するのではなく、
        // 違反ログが出たこと・リクエストが 0 件・該当 URL のフレームが無いことを直接確認する。
        await expect
          .poll(() => violations.some((text) => text.includes('frame-src')))
          .toBe(true);
        expect(navigations).toEqual([]);
        expect(
          page
            .frames()
            .some((candidate) =>
              candidate.url().startsWith('https://example.invalid/'),
            ),
        ).toBe(false);
      } finally {
        page.off('console', recordViolation);
        page.off('request', recordNavigation);
      }
      // 【補足】内容取得を 404 にした状態で「Refresh preview」を押しても、表示中の Version 2 が
      // 初期状態（Count: 0）で再描画されるだけで、content API の読み込み回数は増えない
      // （＝リフレッシュは取得済みの内容から iframe を作り直すだけ）ことを確認する。
      missing = true;
      await page
        .getByRole('button', { name: 'Refresh preview', exact: true })
        .click();
      await expect(frame.getByRole('heading')).toHaveText('Version 2');
      await expect(
        frame.getByRole('button', { name: 'Count: 0' }),
      ).toBeVisible();
      expect(reads).toHaveLength(readCount);
      missing = false;
      await page.reload();
      await expect(frame.getByRole('heading')).toHaveText('Version 2');
      await expect(
        frame.getByRole('button', { name: 'Count: 0' }),
      ).toBeVisible();
    }
    await page
      .getByRole('button', {
        name: `Close Page version ${version}`,
        exact: true,
      })
      .click();
    await expect(
      page.locator('iframe[title="Saved webpage version"]'),
    ).toHaveCount(0);
    await page.reload();
  }
  // 【補足】連続する同じ番号をまとめた読み込み順が 1 → 2 → 1 であること（開いた順に読まれた）と、
  // 総読み込み回数が 8 回以下であること（リロードのたびに無駄に何度も取得しない）を確認する。
  expect(
    reads.filter((version, index) => reads[index - 1] !== version),
  ).toEqual(['1', '2', '1']);
  expect(reads.length).toBeLessThanOrEqual(8);
  expect(liveRequests).toEqual([]);
  missing = true;
  await transcript.locator('[title="Page version 1"] > button').click();
  await expect(
    page.locator('[data-web-shell-saved-preview] [role="alert"]'),
  ).toContainText('missing or has changed');
  await expect(
    page.locator('iframe[title="Saved webpage version"]'),
  ).toHaveCount(0);
  expect(liveRequests).toEqual([]);
});
