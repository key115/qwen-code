// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../../adapters/types';
import { useWorkspaceFileChanges } from './useWorkspaceFileChanges';

// 【補足】このファイルの役割: useWorkspaceFileChanges.ts（会話から「ターンごとの変更ファイル一覧」を作り、
// ワークスペース外や .gitignore 対象のパスを除外して返す React フック。App.tsx・ChatPane.tsx・
// SubagentDetail.tsx から呼ばれる）のテスト。検証の観点:
// - いつ daemon に問い合わせるか（接続状態・トランスクリプト読み込み中・daemon 利用不可・機能の有無）
// - git worktree で作業するセッションのパス範囲（scope）と所有ワークスペース（owner）の決め方
// - 判定待ちの間に無視対象のファイルを一瞬でも表示しないこと、古い応答を捨てること
// - 失敗時は「ワークスペース内か」だけで絞り込む縮退動作（containment-only fallback）
//
// 【補足】モック: vi.hoisted() の値を vi.mock() のファクトリから参照し、useWorkspace（client・capabilities）、
// useConnection（接続状態・トランスクリプト読み込み中か）、useDaemonAvailability（daemon の可用性）を差し替える。
// mock.ignored が daemon の workspaceGitIgnoredPaths（.gitignore 判定 API）で、既定では 'ignored.log' を無視対象と返す。

const mock = vi.hoisted(() => ({
  ignored: vi.fn(),
  workspaceByCwd: vi.fn(),
  features: ['workspace_git_check_ignore'],
  connection: {
    status: 'connected',
    loadingTranscript: false,
  },
  capabilitiesReady: true,
  sessionStatus: vi.fn(),
  availability: 'available',
}));
const client = {
  workspaceByCwd: mock.workspaceByCwd,
  sessionStatus: mock.sessionStatus,
};
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client,
    capabilities: mock.capabilitiesReady
      ? { features: mock.features }
      : undefined,
  }),
  useConnection: () => mock.connection,
}));
vi.mock('../../daemon/availability-context', () => ({
  useDaemonAvailability: () => mock.availability,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const artifacts = new Map();
let root: Root;
let output: ReturnType<typeof useWorkspaceFileChanges>;

// 【補足】1 ターン（id 'turn'）の中で、指定したパスそれぞれに write_file を完了させたメッセージ列を作る。
function messages(...paths: string[]): Message[] {
  return [
    { id: 'turn', role: 'user', content: 'edit' },
    {
      id: 'tools',
      role: 'tool_group',
      tools: paths.map((file_path, index) => ({
        callId: `call-${index}`,
        toolName: 'write_file',
        status: 'completed',
        args: { file_path, content: 'hello\n' },
      })),
    },
  ];
}

// 【補足】フックを呼んで結果を output に書き出すテスト用コンポーネント。gitCwd は git 操作を行うディレクトリ
// （worktree のパス等）を明示する引数で、null は「作業ディレクトリが不明/無い」ことを表す。
// 省略（undefined）時はフックが sessionStatus を問い合わせて worktree のパスを得る。
function Host({
  input,
  session = 'session-1',
  cwd = '/project',
  gitCwd,
}: {
  input: Message[];
  session?: string;
  cwd?: string;
  gitCwd?: string | null;
}) {
  output = useWorkspaceFileChanges(input, artifacts, cwd, session, gitCwd);
  return null;
}

beforeEach(() => {
  artifacts.clear();
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mock.features = ['workspace_git_check_ignore'];
  mock.connection.status = 'connected';
  mock.connection.loadingTranscript = false;
  mock.capabilitiesReady = true;
  mock.availability = 'available';
  mock.sessionStatus.mockReset().mockResolvedValue({});
  mock.workspaceByCwd.mockReturnValue({
    workspaceGitIgnoredPaths: mock.ignored,
  });
  mock.ignored.mockResolvedValue({ ignoredPaths: ['ignored.log'] });
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe('useWorkspaceFileChanges', () => {
  // 【補足】セッションのメタ情報（sessionStatus）は、変更ファイルがあり、かつトランスクリプト読み込みが
  // 終わってから初めて問い合わせる（不要な通信をしない）ことを確認する。
  it('only resolves metadata when file edits are loaded', async () => {
    await act(async () => root.render(<Host input={[]} />));
    expect(mock.sessionStatus).not.toHaveBeenCalled();
    mock.connection.loadingTranscript = true;
    const input = messages('/project/source.ts');
    await act(async () => root.render(<Host input={input} />));
    expect(mock.sessionStatus).not.toHaveBeenCalled();
    mock.connection.loadingTranscript = false;
    await act(async () => root.render(<Host input={input} />));
    expect(mock.sessionStatus).toHaveBeenCalledTimes(1);
    expect(output.get('turn')).toHaveLength(1);
  });

  // 【補足】切断中は問い合わせず、ワークスペース内かどうかだけで絞り込んだ結果を表示する。
  it('does not resolve metadata while the shell is disconnected', async () => {
    mock.features = [];
    mock.connection.status = 'disconnected';
    const input = messages('source.ts');
    await act(async () => root.render(<Host input={input} />));
    expect(mock.sessionStatus).not.toHaveBeenCalled();
    expect(output.get('turn')?.map((change) => change.path)).toEqual([
      'source.ts',
    ]);
  });

  // 【補足】daemon が利用不可の間も同様に問い合わせない。
  it('does not resolve metadata while the daemon is unavailable', async () => {
    mock.features = [];
    mock.availability = 'unavailable';
    const input = messages('source.ts');
    await act(async () => root.render(<Host input={input} />));
    expect(mock.sessionStatus).not.toHaveBeenCalled();
    expect(output.get('turn')?.map((change) => change.path)).toEqual([
      'source.ts',
    ]);
  });

  // 【補足】ignore 判定の機能が無くても、sessionStatus から worktree のパスを得て、その worktree 内の変更だけを
  // 残す（ベースのワークスペース側のファイルは除く）ことを確認する。
  it('resolves worktree containment without the ignore capability', async () => {
    mock.features = [];
    const cwd = '/repo/.qwen/worktrees/one';
    mock.sessionStatus.mockResolvedValue({ worktree: { path: cwd } });
    await act(async () =>
      root.render(
        <Host
          cwd="/repo/packages/web"
          input={messages(`${cwd}/source.ts`, '/repo/packages/web/base.ts')}
        />,
      ),
    );
    expect(mock.sessionStatus).toHaveBeenCalledWith('session-1');
    expect(output.get('turn')?.map((change) => change.path)).toEqual([
      `${cwd}/source.ts`,
    ]);
    expect(mock.ignored).not.toHaveBeenCalled();
  });

  // 【補足】cwd が空で gitCwd が null（作業ディレクトリを公開しない Live セッション等）の場合、範囲で絞り込めないので
  // 編集を捨てずにそのまま残し、ignore 判定もしない。
  it('retains Live edits when the session does not expose its working directory', async () => {
    await act(async () =>
      root.render(
        <Host
          cwd=""
          gitCwd={null}
          input={messages('/conversations/notes/report.md')}
        />,
      ),
    );
    expect(output.get('turn')?.map((change) => change.path)).toEqual([
      '/conversations/notes/report.md',
    ]);
    expect(mock.ignored).not.toHaveBeenCalled();
  });

  // 【補足】gitCwd が worktree のとき、ベースワークスペース相対で記録された成果物パスと worktree 内の変更パスを
  // 同じファイルとして照合（isArtifact: true）し、ignore 判定は worktree 相対パスで worktree を指定して行う。
  // gitCwd が明示されているので sessionStatus は呼ばない。
  it('matches worktree artifacts against the base workspace', async () => {
    const cwd = '/project/.qwen/worktrees/one';
    artifacts.set('turn', [
      { workspacePath: '.qwen/worktrees/one/reports/data.csv' },
    ]);
    await act(async () =>
      root.render(
        <Host gitCwd={cwd} input={messages(`${cwd}/reports/data.csv`)} />,
      ),
    );
    expect(output.get('turn')?.[0].isArtifact).toBe(true);
    expect(mock.ignored).toHaveBeenCalledWith(
      ['reports/data.csv'],
      cwd,
      'session-1',
    );
    expect(mock.sessionStatus).not.toHaveBeenCalled();
  });

  // 【補足】サブエージェントの仮想セッション ID（'subagent.<base64url(親ID)>.<...>'）が渡されたら、sessionStatus も
  // ignore 判定も本物の親セッション ID で行う（仮想 ID では daemon が 'invalid_cwd' で拒否する想定）。
  it('uses the real parent for both metadata and Git when given a virtual session', async () => {
    const parent = '11111111-1111-4111-8111-111111111111';
    const virtual = `subagent.${btoa(parent).replace(/=+$/, '')}.YWdlbnQ`;
    const cwd = '/project/.qwen/worktrees/a';
    mock.sessionStatus.mockResolvedValue({ worktree: { path: cwd } });
    mock.ignored.mockImplementation(async (_paths, _cwd, sessionId) => {
      if (sessionId !== parent) throw new Error('invalid_cwd');
      return { v: 1, ignoredPaths: ['ignored.log'] };
    });
    await act(async () =>
      root.render(
        <Host
          input={messages(`${cwd}/source.ts`, `${cwd}/ignored.log`)}
          session={virtual}
        />,
      ),
    );
    expect(mock.sessionStatus).toHaveBeenCalledWith(parent);
    expect(mock.ignored).toHaveBeenCalledWith(
      ['source.ts', 'ignored.log'],
      cwd,
      parent,
    );
    expect(output.get('turn')?.map((change) => change.path)).toEqual([
      `${cwd}/source.ts`,
    ]);
  });

  // 【補足】sessionStatus の応答を手動で遅らせ（finish を後から呼ぶ Promise）、応答前は何も表示せず ignore 判定も
  // しないこと、応答後に無視対象を除いた結果になることを確認する（無視対象を一瞬表示しないため）。
  it('waits for execution metadata before showing ignored paths', async () => {
    let finish!: (value: object) => void;
    mock.sessionStatus.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await act(async () =>
      root.render(<Host input={messages('source.ts', 'ignored.log')} />),
    );
    expect(output.size).toBe(0);
    expect(mock.ignored).not.toHaveBeenCalled();
    await act(async () => finish({}));
    expect(output.get('turn')?.map((change) => change.path)).toEqual([
      'source.ts',
    ]);
  });

  // 【補足】sessionStatus が失敗したら、ignore 判定はせずワークスペース内かどうかだけで絞り込む（外部パスは除外）。
  it('settles a failed metadata request into containment-only fallback', async () => {
    mock.sessionStatus.mockRejectedValueOnce(new Error('offline'));
    await act(async () =>
      root.render(
        <Host
          input={messages('source.ts', 'ignored.log', '/elsewhere/a.ts')}
        />,
      ),
    );
    expect(output.get('turn')).toHaveLength(2);
    expect(mock.ignored).not.toHaveBeenCalled();
  });
  // 【補足】新しいパスの判定待ちの間も、判定済みのファイル（source.ts）のカードは表示し続ける（ちらつき防止）。
  it('keeps known cards while a new path waits for classification', async () => {
    const input = messages('source.ts');
    await act(async () => root.render(<Host input={input} />));
    let finish: (value: { ignoredPaths: string[] }) => void = () => {};
    mock.ignored.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await act(async () =>
      root.render(<Host input={messages('source.ts', 'new.ts')} />),
    );
    expect(output.get('turn')?.map((change) => change.path)).toEqual([
      'source.ts',
    ]);
    await act(async () => finish({ ignoredPaths: [] }));
    expect(output.get('turn')).toHaveLength(2);
  });

  // 【補足】ワークスペース外のメモリファイル編集が増えても、判定済みの結果を無効化して再問い合わせしない。
  it('does not invalidate known cards for an external memory edit', async () => {
    await act(async () => root.render(<Host input={messages('source.ts')} />));
    await act(async () =>
      root.render(<Host input={messages('source.ts', '/global/memory.md')} />),
    );
    expect(output.get('turn')?.map((change) => change.path)).toEqual([
      'source.ts',
    ]);
    expect(mock.ignored).toHaveBeenCalledTimes(1);
  });

  // 【補足】ignore 判定が一時的に失敗したら（無視対象も含めて表示）、再接続時に判定をやり直して正しく絞り込む。
  it('retries a failed verdict when the session reconnects', async () => {
    const input = messages('source.ts', 'ignored.log');
    mock.ignored.mockRejectedValueOnce(new Error('temporary failure'));
    await act(async () => root.render(<Host input={input} />));
    expect(output.get('turn')).toHaveLength(2);
    mock.connection.status = 'disconnected';
    await act(async () => root.render(<Host input={input} />));
    mock.connection.status = 'connected';
    await act(async () => root.render(<Host input={input} />));
    expect(mock.ignored).toHaveBeenCalledTimes(2);
    expect(output.get('turn')?.map((change) => change.path)).toEqual([
      'source.ts',
    ]);
  });

  // 【補足】gitCwd が null（git の作業ディレクトリ無し）の場合、cwd 配下の出力だけを残し、git の ignore 判定はしない。
  it('keeps standalone outputs and unknown execution roots without querying a base checkout', async () => {
    await act(async () =>
      root.render(
        <Host
          input={messages('/output/report.md', '/other/outside.md')}
          cwd="/output"
          gitCwd={null}
        />,
      ),
    );
    expect(output.get('turn')?.map((change) => change.path)).toEqual([
      '/output/report.md',
    ]);
    expect(mock.ignored).not.toHaveBeenCalled();
  });

  // 【補足】起動直後で capabilities がまだ取得できていない間は何も表示せず、取得後に判定して表示する。
  it('waits for capabilities on a cold load', async () => {
    mock.capabilitiesReady = false;
    const input = messages('source.ts', 'ignored.log');
    await act(async () => root.render(<Host input={input} />));
    expect(output.size).toBe(0);
    mock.capabilitiesReady = true;
    await act(async () => root.render(<Host input={input} />));
    expect(output.get('turn')).toHaveLength(1);
  });

  // 【補足】ignore 判定にはワークスペース内のファイル（相対パス）だけを送り、外部パスや接頭辞だけ一致する別ディレクトリは
  // 送らずに除外する。入力のメッセージ配列は変更しない。
  it('queries only contained files and filters ignored edits', async () => {
    const input = messages(
      '/project/src/a.ts',
      '/project/ignored.log',
      '/project-other/outside.ts',
      '/global/memory.md',
    );
    await act(async () => root.render(<Host input={input} />));
    expect(output.get('turn')?.map((change) => change.path)).toEqual([
      '/project/src/a.ts',
    ]);
    expect(mock.workspaceByCwd).toHaveBeenCalledWith('/project');
    expect(mock.ignored).toHaveBeenCalledWith(
      ['src/a.ts', 'ignored.log'],
      undefined,
      'session-1',
    );
    expect(input).toHaveLength(2);
  });

  // 【補足】ignore 判定機能の無い古い daemon や、判定 API が失敗する場合でも、ワークスペース外（'../outside.ts'）の除外は保つ。
  it('retains containment filtering with old or unavailable daemons', async () => {
    const input = messages('source.ts', 'ignored.log', '../outside.ts');
    mock.features = [];
    await act(async () => root.render(<Host input={input} />));
    expect(output.get('turn')).toHaveLength(2);
    expect(mock.ignored).not.toHaveBeenCalled();
    mock.features = ['workspace_git_check_ignore'];
    mock.ignored.mockRejectedValue(new Error('offline'));
    await act(async () => root.render(<Host input={input} />));
    expect(output.get('turn')).toHaveLength(2);
  });

  // 【補足】アシスタントのテキストがストリーミングで増えるだけ（新しい編集なし）なら、再問い合わせしない。
  it('does not re-query while assistant text streams without new file edits', async () => {
    const input = messages('source.ts', 'ignored.log');
    await act(async () => root.render(<Host input={input} />));
    await act(async () =>
      root.render(
        <Host
          input={[
            ...input,
            { id: 'assistant', role: 'assistant', content: 'more text' },
          ]}
        />,
      ),
    );
    expect(mock.ignored).toHaveBeenCalledTimes(1);
    expect(output.get('turn')).toHaveLength(1);
  });

  // 【補足】セッションを切り替えた後に届いた古いセッションの遅い応答は捨て、新しいセッションの結果を使う（競合状態の防止）。
  it('discards a late response after switching sessions', async () => {
    let finish: (value: { ignoredPaths: string[] }) => void = () => {};
    mock.ignored.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const input = messages('source.ts');
    await act(async () => root.render(<Host input={input} />));
    mock.ignored.mockResolvedValue({ ignoredPaths: [] });
    await act(async () =>
      root.render(<Host input={input} session="session-2" />),
    );
    await act(async () => finish({ ignoredPaths: ['source.ts'] }));
    expect(output.get('turn')).toHaveLength(1);
  });

  // 【補足】既に集計済みのパス（.gitignore）に新しい編集が完了したら、ignore 判定をやり直す。
  // .gitignore に '*.log' を追加したので、ignored.log が次の判定で除外されるようになる。
  it('rechecks ignores after another edit to an already aggregated path', async () => {
    const input = messages('.gitignore', 'ignored.log');
    mock.ignored.mockResolvedValueOnce({ ignoredPaths: [] });
    await act(async () => root.render(<Host input={input} />));
    expect(output.get('turn')).toHaveLength(2);
    const updated: Message[] = [
      ...input,
      {
        id: 'more-tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'edit-ignore',
            toolName: 'edit',
            status: 'completed',
            args: {
              file_path: '.gitignore',
              old_string: '',
              new_string: '*.log',
            },
          },
        ],
      },
    ];
    await act(async () => root.render(<Host input={updated} />));
    expect(mock.ignored).toHaveBeenCalledTimes(2);
    expect(output.get('turn')?.map((change) => change.path)).toEqual([
      '.gitignore',
    ]);
  });

  // 【補足】worktree セッションでは、判定 API は所有者であるベースワークスペース（workspaceByCwd('/project')）経由で呼び、
  // パス範囲（scope）は worktree にする。worktree 外のベース側ファイル（/project/source.ts）は表示しない。
  it('uses a session worktree as scope and the base workspace as owner', async () => {
    mock.ignored.mockResolvedValue({ ignoredPaths: ['ignored.log'] });
    await act(async () =>
      root.render(
        <Host
          input={messages(
            '/project/.qwen/worktrees/a/ignored.log',
            '/project/source.ts',
          )}
          gitCwd="/project/.qwen/worktrees/a"
        />,
      ),
    );
    expect(mock.workspaceByCwd).toHaveBeenCalledWith('/project');
    expect(mock.ignored).toHaveBeenCalledWith(
      ['ignored.log'],
      '/project/.qwen/worktrees/a',
      'session-1',
    );
    expect(output.size).toBe(0);
  });

  // 【補足】大量（257 件）の変更パスは 256 件ずつのバッチで問い合わせる（256 + 1）。
  it('queries a large history in bounded batches', async () => {
    mock.ignored.mockResolvedValue({ ignoredPaths: [] });
    await act(async () =>
      root.render(
        <Host
          input={messages(
            ...Array.from({ length: 257 }, (_, index) => `source${index}.ts`),
          )}
        />,
      ),
    );
    expect(mock.ignored.mock.calls.map(([paths]) => paths.length)).toEqual([
      256, 1,
    ]);
    expect(output.get('turn')).toHaveLength(257);
  });
});
