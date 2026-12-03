// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';

// 【補足】このファイルの役割: 作業ツリーの変更差分を表示する GitDiffDialog / GitDiffContent
// （./GitDiffDialog.tsx。GitDialog の「Changes」タブとしても使われる）の単体テスト。
// デーモン SDK の workspaceGitDiff()（変更ファイル一覧）と workspaceGitDiffFile()（1 ファイルの
// hunk 群）をモックし、一覧表示・ファイル展開時の遅延読み込み・リネーム時の旧パス転送・
// 各種プレースホルダー（git 不可・変更なし・エラー・切り詰め）・StrictMode 下の動作・
// Shiki による構文ハイライト・worktree 用 gitCwd/gitSessionId の転送を検証する。

// 【補足】React の act() をテスト環境内として扱わせるフラグ（無いと act 警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】jsdom には scrollIntoView が無いため空関数で補う（polyfill）。
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// A STABLE client object: the dialog's fetch effect depends on `client`, so a
// fresh object per render (as a naive mock returns) would re-fire it in a loop.
//
// 日本語
// 安定した（毎回同一の）client オブジェクトにする: ダイアログの取得用 effect は `client` に
// 依存しているので、（素朴なモックのように）描画ごとに新しいオブジェクトを返すと
// effect が無限ループで再実行される。
// 【補足】vi.hoisted() は巻き上げられた vi.mock() ファクトリより先に評価されるので、
// ここで作ったモック関数や shikiState をファクトリ内から参照できる。
const { workspaceGitDiff, workspaceGitDiffFile, workspaceClient, shikiState } =
  vi.hoisted(() => {
    const workspaceGitDiff = vi.fn();
    const workspaceGitDiffFile = vi.fn();
    const workspaceClient = {
      workspaceByCwd: () => ({ workspaceGitDiff, workspaceGitDiffFile }),
    };
    // Per-test switch for the highlighter path: `resolvedLang` steers whether
    // buildRows even asks for a highlighter ('text' skips it), `highlighter`
    // (when set) makes getCodeHighlighter resolve instead of reject.
    //
    // 日本語
    // ハイライター経路をテストごとに切り替えるスイッチ: `resolvedLang` は buildRows が
    // そもそもハイライターを要求するかを決め（'text' なら要求しない）、`highlighter` が
    // 設定されていれば getCodeHighlighter が reject ではなく resolve するようになる。
    const shikiState = {
      resolvedLang: 'text',
      highlighter: null as {
        codeToTokens: (
          code: string,
          opts: { lang: string; theme: string },
        ) => { tokens: Array<Array<{ content: string; color?: string }>> };
      } | null,
    };
    return {
      workspaceGitDiff,
      workspaceGitDiffFile,
      workspaceClient,
      shikiState,
    };
  });

// 【補足】デーモン接続用 React SDK の useWorkspace() を差し替え、上の固定 client を返す。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client: workspaceClient }),
}));

// Shiki's WASM engine isn't available under jsdom; by default the stub rejects
// so buildRows takes the plain-text path. A test can install a fake
// highlighter via `shikiState` to exercise the token-interleaving success path.
//
// 日本語
// Shiki（構文ハイライトライブラリ）の WASM エンジンは jsdom 上では使えない。既定では
// スタブが reject するので、buildRows はプレーンテキスト経路を通る。テストは `shikiState`
// 経由で偽のハイライターを入れ、トークンを差し込む成功経路を検証できる。
vi.mock('../messages/codeHighlighter', () => ({
  getCodeHighlighter: vi.fn(() =>
    shikiState.highlighter
      ? Promise.resolve(shikiState.highlighter)
      : Promise.reject(new Error('no shiki in tests')),
  ),
  isTooLargeToHighlight: () => false,
}));

// 【補足】言語解決（コードフェンスの言語名→Shiki の言語 ID）を差し替え、resolvedLang を
// shikiState から返す。'text' ならハイライトを試みない。下の languageForPath も常に 'text'。
vi.mock('../messages/Markdown', () => ({
  resolveFenceLanguage: (lang: string) => ({
    label: lang,
    lang,
    resolvedLang: shikiState.resolvedLang,
  }),
}));

vi.mock('../messages/ToolGroup', () => ({
  languageForPath: () => 'text',
}));

// 【補足】モック登録後に動的 import（トップレベル await）して、モック済み依存で読み込む。
const { GitDiffDialog, GitDiffContent } = await import('./GitDiffDialog');

let container: HTMLDivElement;
let root: Root;

// 【補足】GitDiffDialog を描画する。strict=true なら React.StrictMode で包み、開発時の
// 「マウント→アンマウント→再マウント」の再実行を再現する。
function mount(workspaceCwd = '/repo', strict = false) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const dialog = (
    <I18nProvider language="en">
      <GitDiffDialog workspaceCwd={workspaceCwd} onClose={vi.fn()} />
    </I18nProvider>
  );
  act(() => {
    root.render(strict ? <StrictMode>{dialog}</StrictMode> : dialog);
  });
}

// 【補足】setTimeout(0) を act 内で待ち、モック Promise の解決と再描画を反映させる。
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// 【補足】アンマウント・モック履歴クリアに加え、shikiState を既定（ハイライトなし）に戻す。
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  shikiState.resolvedLang = 'text';
  shikiState.highlighter = null;
});

// 【補足】workspaceGitDiff() のレスポンスを作るヘルパー。既定は src/a.ts（+2/-1）1 件。
// `??`（Null 合体演算子）で未指定項目だけ既定値にする（Java の Optional.orElse に近い）。
function diffPayload(
  overrides: Partial<{
    available: boolean;
    files: Array<Record<string, unknown>>;
    hiddenCount: number;
  }> = {},
) {
  const files = overrides.files ?? [
    {
      path: 'src/a.ts',
      added: 2,
      removed: 1,
      isBinary: false,
      isUntracked: false,
      isDeleted: false,
      truncated: false,
    },
  ];
  return {
    v: 1 as const,
    workspaceCwd: '/repo',
    available: overrides.available ?? true,
    filesCount: files.length,
    linesAdded: 2,
    linesRemoved: 1,
    files,
    hiddenCount: overrides.hiddenCount ?? 0,
  };
}

describe('GitDiffDialog', () => {
  // 【補足】変更ファイル一覧にパスと追加/削除行数（+2 / -1）が出ることを検証する。
  it('renders the changed file list with stats', async () => {
    workspaceGitDiff.mockResolvedValue(diffPayload());
    mount();
    await flush();

    expect(workspaceGitDiff).toHaveBeenCalled();
    expect(document.body.textContent).toContain('src/a.ts');
    expect(document.body.textContent).toContain('+2');
    expect(document.body.textContent).toContain('-1');
  });

  // 【補足】デーモンが件数上限で一部ファイルを省いた（hiddenCount>0）とき、その旨の注記を出すことを検証する。
  it('shows a truncation note when more files are hidden', async () => {
    workspaceGitDiff.mockResolvedValue(diffPayload({ hiddenCount: 3 }));
    mount();
    await flush();

    expect(document.body.textContent).toContain('3 more file(s) not shown');
  });

  // 【補足】ファイル行（aria-expanded="false" のボタン）を展開したときに初めて
  // workspaceGitDiffFile(path, oldPath, gitCwd, sessionId) を呼んで hunk を取得し（遅延読み込み）、
  // 差分行を描画することを検証する。
  it('loads and renders a file diff when expanded', async () => {
    workspaceGitDiff.mockResolvedValue(diffPayload());
    workspaceGitDiffFile.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      path: 'src/a.ts',
      available: true,
      hunks: [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 2,
          lines: ['-const a = 1', '+const a = 2', '+const b = 3'],
        },
      ],
    });
    mount();
    await flush();

    const header = document.body.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement;
    expect(header).not.toBeNull();
    await act(async () => {
      header.click();
    });
    await flush();

    expect(workspaceGitDiffFile).toHaveBeenCalledWith(
      'src/a.ts',
      undefined,
      undefined,
      undefined,
    );
    // Plain-text fallback: the line bodies render without the +/- prefix
    // (the marker is a separate column).
    // （訳）プレーンテキストのフォールバック: 行本文は +/- の接頭辞なしで描画される
    // （記号は別の列に表示される）。
    expect(document.body.textContent).toContain('const a = 2');
    expect(document.body.textContent).toContain('const b = 3');
    expect(document.body.textContent).toContain('const a = 1');
  });

  // 【補足】StrictMode でも展開後に差分が表示されること（「読み込み中」で固まらないこと）の回帰テスト。
  it('still loads a file diff under StrictMode (cancelled flag resets on remount)', async () => {
    // StrictMode replays mount→unmount→mount and a ref persists across the
    // replay, so the row's cancelled flag must reset on mount — otherwise the
    // fetched hunks are dropped and the row sticks on "Loading changes…".
    //
    // 日本語
    // StrictMode はマウント→アンマウント→マウントを再実行し、ref はその再実行をまたいで
    // 値を保持する。そのため行の cancelled フラグはマウント時にリセットしなければならない。
    // さもないと取得した hunk が捨てられ、行が「Loading changes…」のまま止まってしまう。
    workspaceGitDiff.mockResolvedValue(diffPayload());
    workspaceGitDiffFile.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      path: 'src/a.ts',
      available: true,
      hunks: [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          lines: ['-const a = 1', '+const a = 2'],
        },
      ],
    });
    mount('/repo', true);
    await flush();

    const header = document.body.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement;
    expect(header).not.toBeNull();
    await act(async () => {
      header.click();
    });
    await flush();

    expect(document.body.textContent).toContain('const a = 2');
    expect(document.body.textContent).not.toContain('Loading changes…');
  });

  // 【補足】リネームされたファイル（oldPath あり）を展開すると、旧パスも
  // workspaceGitDiffFile の第 2 引数として渡されることを検証する。
  it('forwards the pre-rename oldPath when expanding a renamed file', async () => {
    workspaceGitDiff.mockResolvedValue(
      diffPayload({
        files: [
          {
            path: 'src/new.ts',
            oldPath: 'src/old.ts',
            added: 1,
            removed: 1,
            isBinary: false,
            isUntracked: false,
            isDeleted: false,
            truncated: false,
          },
        ],
      }),
    );
    workspaceGitDiffFile.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      path: 'src/new.ts',
      available: true,
      hunks: [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          lines: ['-const a = 1', '+const a = 2'],
        },
      ],
    });
    mount();
    await flush();

    const header = document.body.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement;
    expect(header).not.toBeNull();
    await act(async () => {
      header.click();
    });
    await flush();

    // The pre-rename path is forwarded so the daemon diffs old→new (rename
    // detection) instead of showing the new path as fully added.
    // （訳）リネーム前のパスを転送するので、デーモンは旧→新で差分を取れる（リネーム検出）。
    // 転送しないと、新しいパスが丸ごと追加されたファイルとして表示されてしまう。
    expect(workspaceGitDiffFile).toHaveBeenCalledWith(
      'src/new.ts',
      'src/old.ts',
      undefined,
      undefined,
    );
  });

  // 【補足】以下 2 件: available=false（git が使えない）とファイル 0 件（クリーンな作業ツリー）の表示。
  it('shows a placeholder when git is unavailable', async () => {
    workspaceGitDiff.mockResolvedValue(
      diffPayload({ available: false, files: [] }),
    );
    mount();
    await flush();

    expect(document.body.textContent).toContain('Git is not available');
  });

  it('shows an empty placeholder for a clean working tree', async () => {
    workspaceGitDiff.mockResolvedValue(diffPayload({ files: [] }));
    mount();
    await flush();

    expect(document.body.textContent).toContain('No changes');
  });

  // 【補足】未追跡（isUntracked）とバイナリ（isBinary）のファイルに、それぞれラベルが付くことを検証する。
  it('marks untracked and binary files in the list', async () => {
    workspaceGitDiff.mockResolvedValue(
      diffPayload({
        files: [
          {
            path: 'new.txt',
            added: 1,
            removed: 0,
            isBinary: false,
            isUntracked: true,
            isDeleted: false,
            truncated: false,
          },
          {
            path: 'logo.png',
            isBinary: true,
            isUntracked: false,
            isDeleted: false,
            truncated: false,
          },
        ],
      }),
    );
    mount();
    await flush();

    expect(document.body.textContent).toContain('Untracked');
    expect(document.body.textContent).toContain('Binary');
  });

  // 【補足】一覧取得（workspaceGitDiff）が失敗したとき、全体のエラー表示になることを検証する。
  it('shows an error placeholder when the diff list fails to load', async () => {
    workspaceGitDiff.mockRejectedValue(new Error('network down'));
    mount();
    await flush();

    expect(document.body.textContent).toContain('Failed to load changes');
  });

  // 【補足】1 ファイルの差分取得だけが失敗した場合は、そのファイル行の中にエラーを出す
  // （一覧全体は壊さない）ことを検証する。
  it('shows a per-file error when a file diff fails to load', async () => {
    workspaceGitDiff.mockResolvedValue(diffPayload());
    workspaceGitDiffFile.mockRejectedValue(new Error('file fetch failed'));
    mount();
    await flush();

    const header = document.body.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement;
    expect(header).not.toBeNull();
    await act(async () => {
      header.click();
    });
    await flush();

    expect(workspaceGitDiffFile).toHaveBeenCalledWith(
      'src/a.ts',
      undefined,
      undefined,
      undefined,
    );
    expect(document.body.textContent).toContain('Failed to load this diff');
  });

  // 【補足】巨大ファイルでデーモンが差分を上限で打ち切った（truncated: true）とき、
  // 見えている先頭部分を描画したうえで「Diff truncated」の注記を出すことを検証する。
  it('labels a capped file diff as truncated', async () => {
    workspaceGitDiff.mockResolvedValue(diffPayload());
    workspaceGitDiffFile.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      path: 'src/a.ts',
      available: true,
      hunks: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 1,
          lines: ['+the visible head of a capped file'],
        },
      ],
      truncated: true,
    });
    mount();
    await flush();

    const header = document.body.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement;
    expect(header).not.toBeNull();
    await act(async () => {
      header.click();
    });
    await flush();

    expect(document.body.textContent).toContain('Diff truncated');
    // The visible window still renders above the note.
    // （訳）見えている範囲は注記の上にそのまま描画される。
    expect(document.body.textContent).toContain('visible head');
  });

  // 【補足】不正な形の hunk で行の組み立て（buildRows）が例外を投げても、
  // 未処理の Promise reject にせずファイル単位のエラー表示になることを検証する。
  it('shows the per-file error when row building rejects on malformed hunks', async () => {
    workspaceGitDiff.mockResolvedValue(diffPayload());
    workspaceGitDiffFile.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      path: 'src/a.ts',
      available: true,
      // `lines: null` makes buildRows throw while iterating — the shape a
      // buggy daemon could emit. Without the .catch this is an unhandled
      // rejection and the diff area silently stays empty.
      //
      // 日本語
      // `lines: null` にすると buildRows が反復中に例外を投げる。バグのあるデーモンが
      // 送ってきうる形である。.catch が無いと未処理の Promise reject になり、差分領域は
      // 何も表示されないまま黙って空になる。
      hunks: [
        { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: null },
      ],
    });
    mount();
    await flush();

    const header = document.body.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement;
    expect(header).not.toBeNull();
    await act(async () => {
      header.click();
    });
    await flush();

    expect(document.body.textContent).toContain('Failed to load this diff');
  });

  // 【補足】ハイライトが成功した場合、旧側（削除行）と新側（追加行）をそれぞれ別に
  // トークン化した結果が使われ、色付き span として描画されることを検証する。
  it('renders Shiki tokens per side when highlighting succeeds', async () => {
    // Steer buildRows onto the highlighter path with a fake tokenizer that
    // emits one colored token per line, so the add row pulls from the new-side
    // tokens and the del row from the old-side tokens.
    //
    // 日本語
    // 1 行につき 1 つの色付きトークンを返す偽のトークナイザーで、buildRows をハイライター
    // 経路へ誘導する。これにより追加行は新側のトークンから、削除行は旧側のトークンから
    // 取り出される。
    shikiState.resolvedLang = 'ts';
    shikiState.highlighter = {
      codeToTokens: (code: string) => ({
        tokens: code
          .split('\n')
          .map((line) => [{ content: line, color: '#ff0000' }]),
      }),
    };
    workspaceGitDiff.mockResolvedValue(diffPayload());
    workspaceGitDiffFile.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      path: 'src/a.ts',
      available: true,
      hunks: [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          lines: ['-const a = 1', '+const a = 2'],
        },
      ],
    });
    mount();
    await flush();

    const header = document.body.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement;
    expect(header).not.toBeNull();
    await act(async () => {
      header.click();
    });
    await flush();

    const colored = Array.from(
      document.body.querySelectorAll('span[style]'),
    ).filter((el) => (el as HTMLElement).style.color !== '');
    const texts = colored.map((el) => el.textContent);
    // Both sides tokenized: the del row from the old side, the add row from
    // the new side — not the plain-text fallback.
    // （訳）両側ともトークン化されている: 削除行は旧側から、追加行は新側から取られており、
    // プレーンテキストのフォールバックではない。
    expect(texts).toContain('const a = 1');
    expect(texts).toContain('const a = 2');
  });

  // 【補足】GitDiffContent に gitCwd（git worktree のパス）と gitSessionId を渡すと、一覧取得と
  // ファイル差分取得の両方の SDK 呼び出しへそのまま転送されることを検証する。セッションが
  // 別の worktree で動いている場合に、ワークスペース本体ではなくその worktree の差分を見るため。
  it('forwards gitCwd to the diff list and file SDK calls', async () => {
    workspaceGitDiff.mockResolvedValue(
      diffPayload({
        files: [
          {
            path: 'src/a.ts',
            added: 1,
            removed: 0,
            isBinary: false,
            isUntracked: false,
            isDeleted: false,
            truncated: false,
          },
        ],
      }),
    );
    workspaceGitDiffFile.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      path: 'src/a.ts',
      available: true,
      hunks: [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          lines: ['-old', '+new'],
        },
      ],
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDiffContent
            workspaceCwd="/repo"
            gitCwd="/worktrees/wt"
            gitSessionId="session-worktree"
          />
        </I18nProvider>,
      );
    });
    await flush();

    expect(workspaceGitDiff).toHaveBeenCalledWith(
      '/worktrees/wt',
      'session-worktree',
    );

    const header = document.body.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement;
    expect(header).not.toBeNull();
    await act(async () => {
      header.click();
    });
    await flush();

    expect(workspaceGitDiffFile).toHaveBeenCalledWith(
      'src/a.ts',
      undefined,
      '/worktrees/wt',
      'session-worktree',
    );
  });
});
