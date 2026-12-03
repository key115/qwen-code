import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  type DaemonRequestRecord,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: Web Shell の「ワークスペース追加（Add workspace）」ダイアログで、
// 別のコンピューター（リモートデーモン）のフォルダーを選んで登録できることを検証する Playwright E2E テスト。
// 構成:
// - ローカル用（ページと同じ origin）とリモート用（REMOTE_ORIGIN）の 2 つのモックデーモンを
//   ./utils/mockDaemon.ts の installMockDaemon() で同じページに同時に仕込む。
// - Settings > Connections からのリモート追加、フォルダー元（Folder source）の切り替え、
//   キャンセル時の URL 復元、リロードしないことなどを個別の test で確認する。
// 実際のデーモンは起動しない（HTTP 要求は page.route() で横取りされる）。
// 実行: packages/web-shell で Playwright を使う（@smoke タグは軽量スモークテスト群の印）。

/**
 * The "connected computer" the Add workspace flow navigates the tab to. Any
 * origin works as long as it differs from the page origin; the mock daemon is
 * installed against this origin and the page controllers fall through to it.
 *
 * 日本語
 * ワークスペース追加フローがタブの接続先とする「接続済みコンピューター」。
 * ページの origin と異なっていればどの origin でもよい。モックデーモンはこの origin に対して
 * インストールされ、ページ側の route ハンドラーは該当しない要求をこちらへフォールスルーさせる。
 */
const REMOTE_ORIGIN = 'http://127.0.0.1:5199';

const REMOTE_CWD = '/srv/remote-project';
const LOCAL_CWD = '/srv/local-project';

/** Only these two exist in the mocked filesystem; each host lists one. （モックのファイルシステムに存在するのはこの 2 つだけで、各ホストが 1 つずつ一覧に出す） */
const REMOTE_FOLDER = 'shared-checkout';
const LOCAL_FOLDER = 'local-checkout';

/**
 * The one directory both hosts list at their filesystem root; each host's
 * fixture below declares what lives inside it. `withAncestorDirectories`
 * derives this root listing from that key, so a browse starting at `/` can
 * descend to the folder instead of meeting a filesystem with no ancestors.
 *
 * 日本語
 * 両ホストがファイルシステムのルート（/）に出す唯一のディレクトリ。中身は下の各ホストの
 * フィクスチャで宣言する。`withAncestorDirectories` がこのキーからルートの一覧を導出するので、
 * `/` から始まる参照（browse）でも、祖先ディレクトリが無いファイルシステムにぶつからず目的のフォルダーまで降りられる。
 */
const ROOT_FOLDER = 'srv';

// 【補足】モックデーモンの capabilities（機能フラグ）として広告する機能名の一覧。
// Web Shell は daemon の /capabilities 応答のこの配列を見て UI を出し分けるため、
// 'dynamic_workspace_registration'（実行中のワークスペース追加）などが無いと
// 「Add workspace」ボタン自体が出ない（【推測】）。
const workspaceFeatures = [
  'session_events',
  'permission_vote',
  'session_permission_vote',
  'session_scope_override',
  'session_source_metadata',
  'dynamic_workspace_registration',
  'persistent_workspace_registration',
  'workspace_display_name',
];

/**
 * Adds the ancestor directories of every listed prefix, so a fixture declaring
 * `/srv` also lists `srv` at `/`. A real filesystem is connected: a browse that
 * starts at the root can descend to any directory on it. Without the ancestors
 * the mocked filesystem is a single directory floating in space, and the only
 * browse that could ever find anything is one seeded from a path inside it —
 * which is how a cwd belonging to a *different* machine came to look like a
 * working seed for this one.
 *
 * 日本語
 * 一覧に載っている各プレフィックスの祖先ディレクトリを追加する。例えば `/srv` を宣言した
 * フィクスチャなら `/` の一覧に `srv` も出るようになる。本物のファイルシステムは繋がっているので、
 * ルートから始めればどのディレクトリにも降りられる。祖先が無いとモックのファイルシステムは
 * 宙に浮いた 1 ディレクトリになり、何かが見つかるのはその内側のパスから始めた参照だけになる。
 * そのせいで、*別の*マシンのものである cwd が、このマシンの開始地点として機能しているように見えていた。
 *
 * 【補足】具体例: 入力 `{ '/srv': ['shared-checkout'] }` →
 * 出力 `{ '/': ['srv'], '/srv': ['shared-checkout'] }`。
 * 深いパス `/a/b` なら `'/': ['a']` と `'/a/': ['b']` が合成される。
 */
function withAncestorDirectories(
  pathSuggestions: Record<string, string[]>,
): Record<string, string[]> {
  const ancestors = new Map<string, Set<string>>();
  for (const prefix of Object.keys(pathSuggestions)) {
    const segments = prefix.split('/').filter(Boolean);
    segments.forEach((segment, depth) => {
      const parent =
        depth === 0 ? '/' : `/${segments.slice(0, depth).join('/')}/`;
      const names = ancestors.get(parent);
      if (names) {
        names.add(segment);
      } else {
        ancestors.set(parent, new Set([segment]));
      }
    });
  }
  const merged: Record<string, string[]> = {};
  for (const [parent, names] of ancestors) {
    merged[parent] = [...names].sort();
  }
  // The fixture's own entries win, so a deliberately declared listing is never
  // replaced by a synthesized one.
  // （フィクスチャ自身のエントリーを優先する。意図して宣言した一覧が合成結果で上書きされないように、
  // スプレッド構文で後ろに置いた pathSuggestions が同じキーを上書きする）
  return { ...merged, ...pathSuggestions };
}

// 【補足】1 台分のホスト（デーモン）のシナリオを作る。cwd を primary かつ trusted な
// ワークスペースとし、pathSuggestions は /workspace-path-suggestions（フォルダー候補 API）の応答元になる。
function hostScenario(
  cwd: string,
  pathSuggestions: Record<string, string[]>,
): WebShellDaemonScenario {
  return createWebShellDaemonScenario({
    workspaceCwd: cwd,
    capabilities: {
      features: workspaceFeatures,
      workspaces: [{ id: 'primary', cwd, primary: true, trusted: true }],
    },
    pathSuggestions: withAncestorDirectories(pathSuggestions),
  });
}

// 【補足】モックデーモンをページに仕込む。origin 省略時は Playwright 設定の baseURL
// （＝ Web Shell を配信するページ自身の origin、つまり「このコンピューター」）に対して登録する。
// 同じ page に 2 回呼ぶと、origin ごとに別のデーモンとして共存する。
function installHost(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
  origin?: string,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: origin ?? String(testInfo.project.use.baseURL),
  });
}

// 【補足】addInitScript はページ内のスクリプトより先に、ドキュメントが読み込まれるたびに実行される。
// localStorage の 'qwen-remote-connections' に REMOTE_ORIGIN を入れておくことで、
// Settings 画面で追加する手順を省き「接続済みコンピューターが 1 台ある」状態から始められる。
/** Seed the connection catalog before the shell boots. （シェルの起動前に接続先カタログを仕込む） */
async function seedConnectedComputer(page: Page): Promise<void> {
  await page.addInitScript(
    (seed: { key: string; origin: string }) => {
      try {
        window.localStorage.setItem(seed.key, JSON.stringify([seed.origin]));
      } catch {
        // Opaque origin (about:blank); this runs again per document.
        // （不透明な origin（about:blank）では localStorage にアクセスできず例外になる。
        // init script はドキュメントごとに再実行されるので、ここは無視してよい）
      }
    },
    { key: 'qwen-remote-connections', origin: REMOTE_ORIGIN },
  );
}

// 【補足】元（source）のシェルを開き、起動ゲート（data-web-shell-gate）が外れて本体が表示されるまで待つ。
// 戻り値の URL は後で「元のタブに戻ったか」を比較するのに使う。
async function gotoSourceShell(page: Page): Promise<string> {
  await page.goto('/');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  return page.url();
}

function addWorkspaceDialog(page: Page) {
  return page.locator('[data-web-shell-dialog-title="Add workspace"]');
}

// 【補足】サイドバーの「Add workspace」ボタンはホバー時にだけ表示される作りのため、
// 先に 2 階層上の親要素（locator('../..')）をホバーしてからクリックする。
async function openFolderBrowser(page: Page): Promise<void> {
  await page
    .getByRole('button', { name: 'Add workspace', exact: true })
    .locator('../..')
    .hover();
  await page
    .getByRole('button', { name: 'Add workspace', exact: true })
    .click();
  await expect(addWorkspaceDialog(page)).toBeVisible();
}

// 【補足】ダイアログの「Folder source」コンボボックスを開き、指定のコンピューターを選ぶ。
// 選択肢のリストはポップオーバー（ポータル）としてダイアログ外に描画されるため、option は page から探す。
async function selectFolderSource(page: Page, source: string): Promise<void> {
  const dialog = addWorkspaceDialog(page);
  await dialog.getByRole('combobox', { name: 'Folder source' }).click();
  await page.getByRole('option', { name: source, exact: true }).click();
}

/**
 * In browse mode a click descends one directory, so reaching a folder below the
 * filesystem root takes one click per level. Asserts the seed on the way, since
 * "starts at the browsed machine's root" is the behaviour under test: the
 * connected daemon's cwd is a path on a different machine.
 *
 * 日本語
 * 参照（browse）モードでは 1 クリックで 1 階層降りるので、ルートより下のフォルダーへは
 * 階層ごとに 1 クリックが必要。途中で開始地点も検証する。「参照対象マシンのルートから始まる」ことが
 * テスト対象の振る舞いだから（接続先デーモンの cwd は別マシン上のパスであり、開始地点に使えない）。
 */
async function browseFromRootInto(
  dialog: Locator,
  name: string,
): Promise<void> {
  await expect(
    dialog.getByRole('combobox', { name: 'Directory path' }),
  ).toHaveValue('/');
  await dialog.getByRole('option', { name: ROOT_FOLDER }).click();
  await expect(
    dialog.getByRole('combobox', { name: 'Directory path' }),
  ).toHaveValue(`/${ROOT_FOLDER}/`);
  await expect(dialog.getByRole('option', { name })).toBeVisible();
}

// 【補足】モックデーモンが記録した要求一覧（daemon.requests）に、条件に合う要求が現れるまで
// expect.poll で待ってからその要求を返す。UI 操作から HTTP 要求までは非同期なので即時チェックでは失敗しうる。
async function waitForRequest(
  daemon: MockDaemonController,
  predicate: (request: DaemonRequestRecord) => boolean,
): Promise<DaemonRequestRecord> {
  await expect.poll(() => daemon.requests.some(predicate)).toBe(true);
  const request = daemon.requests.find(predicate);
  if (!request) throw new Error('Expected daemon request was not recorded.');
  return request;
}

// 【補足】記録された要求ボディ（unknown 型）をオブジェクトとして取り出す型ガード的ヘルパー。
// TypeScript の unknown は Java の Object に近く、使う前に typeof などで絞り込む必要がある。
function requestBody(request: DaemonRequestRecord): Record<string, unknown> {
  const body = request.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error(
      `Expected an object body for ${request.method} ${request.path}`,
    );
  }
  return body as Record<string, unknown>;
}

// 【補足】Settings > Connections でデーモンのアドレスを入力して「Add connection」すると、
// 1. 接続先の検証のため一度シェルがリロード（リモート側へ遷移）し、
// 2. 検証後に元の origin の /settings?settings=Connections に戻り、
// 3. localStorage に接続先が保存され、ワークスペース追加ダイアログのフォルダー元にも出る、
// という一連の流れを検証する。
test('Settings adds a verified computer and returns to Connections @smoke', async ({
  page,
}, testInfo) => {
  await installHost(
    page,
    hostScenario(LOCAL_CWD, { '/srv': [LOCAL_FOLDER] }),
    testInfo,
  );
  await installHost(
    page,
    hostScenario(REMOTE_CWD, { '/srv': [REMOTE_FOLDER] }),
    testInfo,
    REMOTE_ORIGIN,
  );

  const sourceUrl = await gotoSourceShell(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .getByRole('button', { name: 'Settings', exact: true })
    .first()
    .click();
  await page
    .getByRole('navigation', { name: 'Settings' })
    .getByRole('button', { name: /^Connections/ })
    .click();
  await page.getByLabel('Daemon address').fill(REMOTE_ORIGIN);
  await Promise.all([
    page.waitForURL(
      (url) =>
        url.origin === new URL(sourceUrl).origin &&
        url.pathname === '/settings' &&
        url.searchParams.get('settings') === 'Connections',
    ),
    page.getByRole('button', { name: 'Add connection' }).click(),
  ]);

  // `?fanout=` names the hosts this document may reach; the shell keeps it in
  // the URL so the next load's CSP still covers them, so compare without it.
  //
  // 日本語
  // `?fanout=` はこのドキュメントが通信してよいホストを列挙するパラメーター。次回読み込み時の
  // CSP（Content Security Policy）がそのホストを許可し続けるようシェルが URL に残すので、比較時は取り除く。
  await expect
    .poll(
      () => {
        const landed = new URL(page.url());
        landed.searchParams.delete('fanout');
        return landed.href;
      },
      // Verification and return each reload the shell before the marker clears.
      // （検証と復帰でそれぞれシェルがリロードされ、その後に再開マーカーが消えるので、長めに待つ）
      { timeout: 30_000 },
    )
    .toBe(new URL('/settings', sourceUrl).href);
  await expect(
    page
      .getByRole('navigation', { name: 'Settings' })
      .getByRole('button', { name: /^Connections/ }),
  ).toHaveAttribute('aria-current', 'page');
  // The host group label now renders this host too, so scope to the saved
  // connection chip that adding the computer created.
  // （ホストのグループ見出しにもこのホスト名が出るようになったので、コンピューター追加で作られた
  // 保存済み接続チップ（title 属性が origin のボタン）に絞って確認する）
  await expect(page.locator(`button[title="${REMOTE_ORIGIN}"]`)).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.parse(
          window.localStorage.getItem('qwen-remote-connections') || '[]',
        ),
      ),
    )
    .toEqual([REMOTE_ORIGIN]);

  await page.getByTestId('panel-back').click();
  await openFolderBrowser(page);
  await addWorkspaceDialog(page)
    .getByRole('combobox', { name: 'Folder source' })
    .click();
  await expect(
    page.getByRole('option', { name: '127.0.0.1:5199', exact: true }),
  ).toBeVisible();
});

// 【補足】フォルダー元にリモートを選ぶと、タブを遷移させずに元デーモンのプロキシ経由で
// リモートのフォルダー一覧を取得し、選んだフォルダーの登録（POST /workspaces）は
// リモート側だけに送られ、登録確定時に初めてタブが ?daemon=<リモート> へ切り替わることを検証する。
test('the resumed browser lists the chosen computer directories @smoke', async ({
  page,
}, testInfo) => {
  const local = await installHost(
    page,
    hostScenario(LOCAL_CWD, { '/srv': [LOCAL_FOLDER] }),
    testInfo,
  );
  const remote = await installHost(
    page,
    hostScenario(REMOTE_CWD, { '/srv': [REMOTE_FOLDER] }),
    testInfo,
    REMOTE_ORIGIN,
  );
  await seedConnectedComputer(page);

  const sourceUrl = await gotoSourceShell(page);
  await openFolderBrowser(page);
  const sourceSelector = addWorkspaceDialog(page).getByRole('combobox', {
    name: 'Folder source',
  });
  await expect(sourceSelector).toHaveText('This computer');
  await expect(addWorkspaceDialog(page).getByRole('radio')).toHaveCount(0);
  await expect(
    addWorkspaceDialog(page).getByRole('option', { name: LOCAL_FOLDER }),
  ).toBeVisible();
  await selectFolderSource(page, '127.0.0.1:5199');

  // Browsing the chosen computer no longer navigates the tab: the folder list
  // is fetched through the source daemon's proxy route and shown in place.
  // （選んだコンピューターを参照してもタブは遷移しない。フォルダー一覧は元デーモンの
  // プロキシ経由で取得され、その場に表示される）
  await expect(page).toHaveURL(sourceUrl);
  expect(new URL(page.url()).searchParams.has('daemon')).toBe(false);

  const dialog = addWorkspaceDialog(page);
  await expect(dialog).toBeVisible();
  // The chosen computer is browsed from its own filesystem root, not from a cwd
  // belonging to this one, so walking down to its folder is part of the flow.
  // （選んだコンピューターは、こちらの cwd ではなく自分のファイルシステムのルートから参照される。
  // そのためフォルダーまで降りていく操作もフローの一部）
  await browseFromRootInto(dialog, REMOTE_FOLDER);
  // The same browser now shows only the chosen computer's folders.
  // （同じブラウザーには、選んだコンピューターのフォルダーだけが表示される）
  await expect(dialog.getByRole('option', { name: LOCAL_FOLDER })).toHaveCount(
    0,
  );
  await waitForRequest(
    local,
    (request) =>
      request.method === 'GET' &&
      request.path === '/workspace-path-suggestions',
  );
  await waitForRequest(
    remote,
    (request) =>
      request.method === 'GET' &&
      request.path === '/workspace-path-suggestions',
  );

  // Choosing a folder registers it on the chosen computer, not on the source.
  // （フォルダーを選ぶと、元ではなく選んだコンピューター側に登録される）
  await dialog.getByRole('option', { name: REMOTE_FOLDER }).click();
  await dialog.getByRole('button', { name: 'Add this folder' }).click();
  const added = await waitForRequest(
    remote,
    (request) => request.method === 'POST' && request.path === '/workspaces',
  );
  expect(requestBody(added)['cwd']).toBe(`/srv/${REMOTE_FOLDER}/`);
  expect(
    local.requests.filter(
      (request) => request.method === 'POST' && request.path === '/workspaces',
    ),
  ).toEqual([]);

  // Confirming the add is what hands the tab over to the chosen computer.
  // （追加を確定した時点で初めて、タブが選んだコンピューターに引き渡される）
  await expect
    .poll(() => new URL(page.url()).searchParams.get('daemon'))
    .toBe(REMOTE_ORIGIN);
});

// 【補足】リモートを参照中にキャンセルすると、元の URL にそのまま戻り、再開マーカー等の
// クエリパラメーターが残らず、リモートへの登録要求も一切送られないことを検証する。
test('cancelling returns to the exact source tab @smoke', async ({
  page,
}, testInfo) => {
  await installHost(
    page,
    hostScenario(LOCAL_CWD, { '/srv': [LOCAL_FOLDER] }),
    testInfo,
  );
  const remote = await installHost(
    page,
    hostScenario(REMOTE_CWD, { '/srv': [REMOTE_FOLDER] }),
    testInfo,
    REMOTE_ORIGIN,
  );
  await seedConnectedComputer(page);

  await gotoSourceShell(page);
  const sourceUrl = page.url();
  await openFolderBrowser(page);
  await selectFolderSource(page, '127.0.0.1:5199');
  await browseFromRootInto(addWorkspaceDialog(page), REMOTE_FOLDER);

  await addWorkspaceDialog(page)
    .getByRole('button', { name: 'Cancel', exact: true })
    .click();

  // Back on the source tab, with the resume marker and any credential gone.
  // （元のタブに戻り、再開マーカーや資格情報（credential）は消えていること）
  await expect(page).toHaveURL(sourceUrl);
  await expect(addWorkspaceDialog(page)).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Add workspace', exact: true }),
  ).toBeVisible();
  // `?fanout=` outlives the flow by design (it keeps the next load's CSP
  // covering the saved hosts), so only the resume marker must be gone.
  // （`?fanout=` は意図的にフロー終了後も残る（次回読み込みの CSP が保存済みホストを許可し続けるため）。
  // よって消えているべきなのは再開マーカーだけで、fanout を除いたクエリが空であることを確認する）
  const residualParams = new URL(page.url()).searchParams;
  residualParams.delete('fanout');
  expect(residualParams.toString()).toBe('');
  expect(
    remote.requests.filter(
      (request) => request.method === 'POST' && request.path === '/workspaces',
    ),
  ).toEqual([]);
});

// 【補足】一度リモートを選んだ後に「This computer」へ戻せること、その際にページ遷移や
// 追加の確認ダイアログが挟まらず、ローカルのフォルダー一覧に戻ることを検証する。
test('the folder source selector can return to this computer @smoke', async ({
  page,
}, testInfo) => {
  await installHost(
    page,
    hostScenario(LOCAL_CWD, { '/srv': [LOCAL_FOLDER] }),
    testInfo,
  );
  await installHost(
    page,
    hostScenario(REMOTE_CWD, { '/srv': [REMOTE_FOLDER] }),
    testInfo,
    REMOTE_ORIGIN,
  );
  await seedConnectedComputer(page);

  const sourceUrl = await gotoSourceShell(page);
  const sourceOrigin = new URL(sourceUrl).origin;
  await openFolderBrowser(page);
  await selectFolderSource(page, '127.0.0.1:5199');
  await browseFromRootInto(addWorkspaceDialog(page), REMOTE_FOLDER);

  await selectFolderSource(page, 'This computer');

  // The browser stays open on the source tab, without a separate host chooser
  // or a second "unfamiliar address" confirmation.
  // （ブラウザーは元のタブで開いたまま。別のホスト選択画面や、2 回目の
  // 「見慣れないアドレス」確認は出ない）
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await expect(page).toHaveURL(sourceUrl);
  const dialog = addWorkspaceDialog(page);
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole('combobox', { name: 'Folder source' }),
  ).toHaveText('This computer');
  await expect(
    dialog.getByRole('option', { name: LOCAL_FOLDER }),
  ).toBeVisible();
  expect(new URL(page.url()).origin).toBe(sourceOrigin);
});

// 【補足】既定のフォルダー元（This computer）ではシェルが再読み込みされないことを、
// page の 'load' イベント回数（loads 配列が 1 件のまま）で検証する。再読み込みされると
// 開いているセッションや SSE 接続が切れてしまうため、これは重要な回帰防止。
test('the default source browses local folders without reloading the shell @smoke', async ({
  page,
}, testInfo) => {
  const local = await installHost(
    page,
    hostScenario(LOCAL_CWD, { '/srv': [LOCAL_FOLDER] }),
    testInfo,
  );
  await installHost(
    page,
    hostScenario(REMOTE_CWD, { '/srv': [REMOTE_FOLDER] }),
    testInfo,
    REMOTE_ORIGIN,
  );
  await seedConnectedComputer(page);
  const loads: string[] = [];
  page.on('load', () => loads.push(page.url()));

  await gotoSourceShell(page);
  const sourceUrl = page.url();
  await openFolderBrowser(page);
  const dialog = addWorkspaceDialog(page);
  await expect(
    dialog.getByRole('combobox', { name: 'Folder source' }),
  ).toHaveText('This computer');
  await expect(dialog.getByRole('radio')).toHaveCount(0);

  // The daemon this tab already talks to needs no handover, so the shell is
  // never reloaded — the open session and its socket survive the add.
  // （このタブが既に通信しているデーモンには引き渡し（handover）が不要なので、シェルは
  // 一度もリロードされない。開いているセッションとそのソケットは追加操作の後も生き残る）
  await expect(
    dialog.getByRole('option', { name: LOCAL_FOLDER }),
  ).toBeVisible();
  expect(new URL(page.url()).origin).toBe(new URL(sourceUrl).origin);
  expect(new URL(page.url()).searchParams.has('addRemoteWorkspace')).toBe(
    false,
  );
  expect(loads).toHaveLength(1);
  await waitForRequest(
    local,
    (request) =>
      request.method === 'GET' &&
      request.path === '/workspace-path-suggestions',
  );
});

// 【補足】接続済みコンピューターが無い場合（seedConnectedComputer を呼ばない）、
// 中間の場所選択ステップ無しでフォルダーブラウザーが直接開き、フォルダー元の選択肢が
// 「This computer」1 つだけであることを検証する。
test('with no connected computer the folder browser opens directly @smoke', async ({
  page,
}, testInfo) => {
  const local = await installHost(
    page,
    hostScenario(LOCAL_CWD, { '/srv': [LOCAL_FOLDER] }),
    testInfo,
  );
  const loads: string[] = [];
  page.on('load', () => loads.push(page.url()));

  await gotoSourceShell(page);
  await page
    .getByRole('button', { name: 'Add workspace', exact: true })
    .locator('../..')
    .hover();
  await page
    .getByRole('button', { name: 'Add workspace', exact: true })
    .click();

  // There is still no intermediate location step. The selector has only the
  // current computer until a remote is configured in Settings > Connections.
  // （中間の場所選択ステップは今も無い。Settings > Connections でリモートを設定するまで、
  // セレクターには現在のコンピューターしか無い）
  const dialog = addWorkspaceDialog(page);
  await expect(
    dialog.getByRole('option', { name: LOCAL_FOLDER }),
  ).toBeVisible();
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  await expect(
    dialog.getByRole('combobox', { name: 'Folder source' }),
  ).toHaveText('This computer');
  await dialog.getByRole('combobox', { name: 'Folder source' }).click();
  await expect(page.getByRole('option')).toHaveCount(1);
  expect(loads).toHaveLength(1);
  await waitForRequest(
    local,
    (request) =>
      request.method === 'GET' &&
      request.path === '/workspace-path-suggestions',
  );
});
