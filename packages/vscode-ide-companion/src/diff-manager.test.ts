/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// VS Code 拡張の DiffManager（src/diff-manager.ts）を検証する。DiffManager は、CLI（エージェント）が
// ファイル編集を提案したときに VS Code の差分エディタ（vscode.diff）を開き、利用者の承認/却下や
// 手編集の結果を MCP 通知（JSON-RPC notification）で CLI へ返す役割を持つ。
// 主な検証観点:
//  1. パス解決: 相対パス/絶対パスどちらで開いても閉じられること、通知では開いたときの文字列を
//     そのまま返すこと（CLI 側はその文字列をキーに Promise を待っているため）
//  2. 書き込み可否（readOnly）と、同一内容の差分の再利用（重複抑止）の条件
//  3. 権限リクエスト（permissionRequestId）に結びついた差分の、閉じられ方と通知
// `vscode` モジュールは存在しないため、必要最小限の API を vi.mock で用意している。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JSONRPCNotification } from '@modelcontextprotocol/sdk/types.js';
import path from 'node:path';
import { DiffContentProvider, DiffManager } from './diff-manager.js';

const workspaceRoot = path.resolve('/test/workspace1');
const workspaceFile = path.join(workspaceRoot, 'src/foo.ts');

// 【補足】vi.mock のファクトリから参照するモックは vi.hoisted() で先に作る（巻き上げ対策）。
const { workspaceMock, openTextDocument, executeCommand, tabGroups } =
  vi.hoisted(() => ({
    workspaceMock: {
      workspaceFolders: [] as Array<{ uri: { fsPath: string } }>,
    },
    openTextDocument: vi.fn(),
    executeCommand: vi.fn(),
    tabGroups: { all: [] as unknown[], close: vi.fn() },
  }));

// A minimal stand-in for vscode.Uri: enough structure for the scheme/query
// rewrites DiffManager does and a stable toString() for its map keys.
// （訳）vscode.Uri の最小限の代役。DiffManager が行う scheme / query の書き換えに足る構造と、
// 内部 Map のキーに使う安定した toString() を備える。
function makeUri(fsPath: string, scheme = 'file', query = '') {
  return {
    fsPath,
    scheme,
    query,
    with(change: { scheme?: string; query?: string }) {
      return makeUri(fsPath, change.scheme ?? scheme, change.query ?? query);
    },
    toString() {
      return `${scheme}://${fsPath}${query ? `?${query}` : ''}`;
    },
  };
}

vi.mock('vscode', () => ({
  workspace: {
    get workspaceFolders() {
      return workspaceMock.workspaceFolders;
    },
    openTextDocument,
    onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
  },
  window: {
    activeTextEditor: undefined,
    onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
    tabGroups,
  },
  commands: { executeCommand },
  ViewColumn: { Active: -1, Beside: -2 },
  Uri: {
    file: (fsPath: string) => makeUri(fsPath),
    joinPath: (base: { fsPath: string }, filePath: string) =>
      makeUri(path.join(base.fsPath, filePath)),
  },
  EventEmitter: class {
    private listeners: Array<(e: unknown) => void> = [];
    event = (listener: (e: unknown) => void) => {
      this.listeners.push(listener);
      return { dispose: vi.fn() };
    };
    fire = (e: unknown) => {
      for (const listener of this.listeners) listener(e);
    };
    dispose = () => {
      this.listeners.length = 0;
    };
  },
}));

// 【補足】extension.js を本物のまま読むと拡張全体の初期化コードまで評価されるため、
// DiffManager が使う定数 DIFF_SCHEME だけを返すモックにする。エディタグループ探索も無効化する。
vi.mock('./extension.js', () => ({ DIFF_SCHEME: 'qwen-diff' }));

vi.mock('./utils/editorGroupUtils.js', () => ({
  findLeftGroupOfChatWebview: () => undefined,
  findRightGroupOfChatWebview: () => undefined,
}));

describe('DiffManager path resolution', () => {
  let diffManager: DiffManager;
  let notifications: JSONRPCNotification[];

  beforeEach(() => {
    vi.clearAllMocks();
    workspaceMock.workspaceFolders = [{ uri: { fsPath: workspaceRoot } }];
    tabGroups.all = [];
    // The right-hand pane is read back through openTextDocument when a diff is
    // closed; the text it returns is what closeDiff resolves with.
    // （訳）差分を閉じるとき右側ペインの内容は openTextDocument で読み戻され、その文字列が
    // closeDiff の戻り値（Promise の解決値）になる。
    // 【補足】onDidChange に登録したリスナーで、CLI へ送られるはずの通知を notifications に集める。
    openTextDocument.mockResolvedValue({ getText: () => 'new content' });

    diffManager = new DiffManager(() => {}, new DiffContentProvider());
    notifications = [];
    diffManager.onDidChange((n) => notifications.push(n));
  });

  // 【補足】以下 3 件: 相対パスで開いて相対/絶対で閉じる、絶対で開いて相対で閉じる、のいずれでも
  // 同じ差分として見つかり、右側の内容が返ることを確認する。
  it('closes a diff opened with a workspace-relative path', async () => {
    await diffManager.showDiff('src/foo.ts', 'old', 'new');

    await expect(diffManager.closeDiff('src/foo.ts')).resolves.toBe(
      'new content',
    );
  });

  it('closes a relative-opened diff when asked with the absolute path', async () => {
    await diffManager.showDiff('src/foo.ts', 'old', 'new');

    await expect(diffManager.closeDiff(workspaceFile)).resolves.toBe(
      'new content',
    );
  });

  it('closes an absolute-opened diff when asked with the relative path', async () => {
    await diffManager.showDiff(workspaceFile, 'old', 'new');

    await expect(diffManager.closeDiff('src/foo.ts')).resolves.toBe(
      'new content',
    );
  });

  it('closes the entry the caller specified, not just the first same-file entry, when two sessions hold the same file open with different content', async () => {
    // Two entries for the same file coexist because hasExistingDiff only
    // dedupes on identical old/new content: a webview permission-preview
    // diff opened with the absolute form, and a second session's differently
    // proposed edit opened with the relative form.
    //
    // 日本語
    // 同じファイルに 2 つのエントリが共存し得る。hasExistingDiff は old/new の内容が同一の場合しか
    // 重複排除しないためで、例えば Webview の権限プレビュー差分が絶対パスで開かれ、別セッションが
    // 異なる編集案を相対パスで開いた場合がそれにあたる。
    await diffManager.showDiff(workspaceFile, 'o1', 'n1');
    const firstRightUri = executeCommand.mock.calls.find(
      (call) => call[0] === 'vscode.diff',
    )?.[2];

    await diffManager.showDiff('src/foo.ts', 'o2', 'n2');
    const secondRightUri = executeCommand.mock.calls
      .filter((call) => call[0] === 'vscode.diff')
      .at(-1)?.[2];

    openTextDocument.mockImplementation((uri: unknown) => ({
      getText: () => (uri === secondRightUri ? 'n2' : 'n1'),
    }));

    // Closing with the same form the second entry was opened with must
    // close the second entry, not silently fall back to the first one that
    // happens to share a resolvedFilePath.
    // （訳）2 つ目のエントリを開いたときと同じ表記で閉じたら、2 つ目が閉じられなければならない。
    // たまたま解決後のパス（resolvedFilePath）が同じ 1 つ目に黙ってフォールバックしてはならない。
    await expect(diffManager.closeDiff('src/foo.ts')).resolves.toBe('n2');
    expect(firstRightUri).not.toBe(secondRightUri);
  });

  // 【補足】通知の filePath は「閉じるときに使ったパス」ではなく「開いたときのパス」であることを確認する。
  it('echoes the path the diff was opened with, not the one used to close', async () => {
    await diffManager.showDiff('src/foo.ts', 'old', 'new');
    await diffManager.closeDiff(workspaceFile);

    expect(notifications).toHaveLength(1);
    expect(notifications[0].params).toMatchObject({
      filePath: 'src/foo.ts',
      content: 'new content',
    });
  });

  it('echoes the caller-supplied path byte for byte, even when it is not normalize-stable', async () => {
    // The CLI keys its pending openDiff promise by the exact string it sent.
    // If the echo comes back normalized, a key like 'src/./foo.ts' no longer
    // matches, and the CLI's promise for it never settles.
    // （訳）CLI は保留中の openDiff の Promise を、自分が送った文字列そのものをキーに管理している。
    // 返す値を正規化してしまうと 'src/./foo.ts' のようなキーが一致しなくなり、CLI 側の Promise が
    // 永遠に解決しない（エージェントが承認待ちで固まる）。
    await diffManager.showDiff('src/./foo.ts', 'old', 'new');
    await diffManager.closeDiff('src/foo.ts');

    expect(notifications).toHaveLength(1);
    expect(notifications[0].params).toMatchObject({
      filePath: 'src/./foo.ts',
      content: 'new content',
    });
  });

  // 【補足】vscode.diff に渡す左右の Uri は、ワークスペース基準で解決した絶対パスになることを確認する。
  // 続くテストでは、旧内容を省略した場合に解決済みパスのファイルから旧内容を読むこと、
  // ワークスペースが無い場合は生のパスにフォールバックすることを確認する。
  it('opens the diff against the resolved path', async () => {
    await diffManager.showDiff('src/foo.ts', 'old', 'new');

    const diffCall = executeCommand.mock.calls.find(
      (call) => call[0] === 'vscode.diff',
    );
    expect(diffCall?.[1].fsPath).toBe(workspaceFile);
    expect(diffCall?.[2].fsPath).toBe(workspaceFile);
  });

  it('reads the old content from the resolved path', async () => {
    await diffManager.showDiff('src/foo.ts', 'new');

    expect(openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({ fsPath: workspaceFile }),
    );
  });

  it('falls back to the raw path when no workspace folder is open', async () => {
    workspaceMock.workspaceFolders = [];

    await diffManager.showDiff('src/foo.ts', 'old', 'new');
    await expect(diffManager.closeDiff('src/foo.ts')).resolves.toBe(
      'new content',
    );

    const diffCall = executeCommand.mock.calls.find(
      (call) => call[0] === 'vscode.diff',
    );
    expect(diffCall?.[1].fsPath).toBe(path.normalize('src/foo.ts'));
  });

  // 【補足】一致する差分が無ければ undefined を返し、通知も送らない。
  // 次のテストは第 2 引数 suppressNotification=true で通知を抑止できることを確認する。
  it('returns undefined when no diff matches the requested path', async () => {
    await diffManager.showDiff('src/foo.ts', 'old', 'new');

    await expect(
      diffManager.closeDiff('src/other.ts'),
    ).resolves.toBeUndefined();
    expect(notifications).toHaveLength(0);
  });

  it('suppresses the notification when asked to', async () => {
    await diffManager.showDiff('src/foo.ts', 'old', 'new');
    await diffManager.closeDiff('src/foo.ts', true);

    expect(notifications).toHaveLength(0);
  });
});

const WRITABLE_COMMAND =
  'workbench.action.files.setActiveEditorWriteableInSession';

// `vscode.diff` is called as (command, left, right, title, options): the left
// side is the read-only old document, the right side the writable one the vote
// commands and the dismissal keying both resolve through.
//
// 日本語
// `vscode.diff` は (command, left, right, title, options) の形で呼ばれる。左側は読み取り専用の旧ドキュメント、
// 右側は書き込み可能なドキュメントで、承認/却下（vote）コマンドも、閉じられたことの検出のキーも右側を基準にする。
// 【補足】以下のヘルパーは、モックに記録された最初の vscode.diff 呼び出しから左右の Uri を取り出す。
function openedDiffCall(): unknown[] {
  const call = executeCommand.mock.calls.find(
    ([command]) => command === 'vscode.diff',
  );
  if (!call) throw new Error('no diff was opened');
  return call;
}

function lastOpenedLeftUri(): { toString(): string } {
  return openedDiffCall()[1] as { toString(): string };
}

function lastOpenedRightUri(): { toString(): string } {
  return openedDiffCall()[2] as { toString(): string };
}

// 【補足】通常の差分は右側を編集可能にする（VS Code の「セッション中だけ書き込み可能にする」コマンドを実行）。
// IDE モードの承認では利用者が提案を手直しして CLI に返せるようにするため。readOnly 指定時は
// 編集結果を CLI に返せないフロー（Web Shell の承認など）なので、ロックしたまま開く。
describe('DiffManager.showDiff writability', () => {
  beforeEach(() => {
    executeCommand.mockClear();
  });

  function createManager(): InstanceType<typeof DiffManager> {
    return new DiffManager(() => {}, new DiffContentProvider());
  }

  it('makes regular diffs editable so IDE-mode approvals can round-trip edits', async () => {
    const manager = createManager();

    await manager.showDiff('/workspace/foo.ts', 'old', 'new');

    expect(executeCommand).toHaveBeenCalledWith(WRITABLE_COMMAND);
  });

  it('keeps read-only diffs locked for flows that cannot round-trip edits', async () => {
    const manager = createManager();

    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
    });

    expect(executeCommand).not.toHaveBeenCalledWith(WRITABLE_COMMAND);
    // The diff itself still opens.
    // （訳）差分エディタ自体は開かれる。
    expect(executeCommand).toHaveBeenCalledWith(
      'vscode.diff',
      expect.anything(),
      expect.anything(),
      expect.stringContaining('foo.ts'),
      expect.anything(),
    );
  });
});

// 【補足】同じ (パス, 旧内容, 新内容) の差分要求が短時間に繰り返されたときの再利用（重複抑止）ルール。
// 書き込み可否が異なる要求は別物として新しく開き、同じなら抑止することを確認する。
describe('DiffManager.showDiff reuse', () => {
  beforeEach(() => {
    executeCommand.mockClear();
  });

  function createManager(): InstanceType<typeof DiffManager> {
    return new DiffManager(() => {}, new DiffContentProvider());
  }

  function diffOpenCount(): number {
    return executeCommand.mock.calls.filter(
      ([command]) => command === 'vscode.diff',
    ).length;
  }

  it('opens a fresh diff instead of reusing a writable twin for a read-only request', async () => {
    const manager = createManager();

    // IDE-mode flow opens a writable diff for this (path, old, new) triple.
    // （訳）IDE モードのフローが、この (path, old, new) の組で書き込み可能な差分を開く。
    await manager.showDiff('/workspace/foo.ts', 'old', 'new');
    executeCommand.mockClear();

    // A web-shell approval for the same triple must get its own read-only
    // diff; reusing the writable one would invite hand-edits that the
    // approving tool then silently discards (and inside the dedupe window
    // the request would otherwise be suppressed outright).
    //
    // 日本語
    // 同じ組に対する Web Shell の承認には、専用の読み取り専用差分を開かなければならない。書き込み可能な
    // 差分を使い回すと手編集を誘ってしまうが、承認するツールはその編集を黙って捨てる
    // （しかも重複抑止の時間枠内だと、要求そのものが完全に抑止されてしまう）。
    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
    });

    expect(diffOpenCount()).toBe(1);
    expect(executeCommand).not.toHaveBeenCalledWith(WRITABLE_COMMAND);
  });

  it('opens a fresh diff instead of reusing a read-only twin for a writable request', async () => {
    const manager = createManager();

    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
    });
    executeCommand.mockClear();

    // The IDE-mode flow needs an editable right side to round-trip edits;
    // refocusing the locked diff would take that away.
    // （訳）IDE モードのフローは編集を返すため右側が編集可能である必要がある。
    // ロックされた差分に再フォーカスするだけでは、それができなくなる。
    await manager.showDiff('/workspace/foo.ts', 'old', 'new');

    expect(diffOpenCount()).toBe(1);
    expect(executeCommand).toHaveBeenCalledWith(WRITABLE_COMMAND);
  });

  it('still dedupes repeat requests with matching writability', async () => {
    const manager = createManager();

    await manager.showDiff('/workspace/foo.ts', 'old', 'new');
    executeCommand.mockClear();

    // Same writability inside the dedupe window: suppressed entirely.
    // （訳）重複抑止の時間枠内で書き込み可否も同じなら、完全に抑止される（差分は開かれない）。
    await manager.showDiff('/workspace/foo.ts', 'old', 'new');
    expect(diffOpenCount()).toBe(0);

    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
    });
    executeCommand.mockClear();
    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
    });
    expect(diffOpenCount()).toBe(0);
  });
});

// 【補足】権限リクエスト（ツール実行の承認待ち）に結びついた差分が、投票（承認/却下）されずに閉じられた
// ことを onDidClosePermissionDiff イベントで知らせる仕組みの検証。extension.ts がこのイベントを受けて
// チャット側の承認待ちを解除する。通知すべき場合と、通知してはいけない場合（承認と無関係な差分、
// チャット側自身が閉じた場合、dispose 後）を区別している。
// cancelDiff は、利用者がタブを閉じたときに onDidCloseTextDocument 経由で呼ばれる処理。
describe('DiffManager permission diff dismissal', () => {
  beforeEach(() => {
    executeCommand.mockClear();
    openTextDocument.mockResolvedValue({ getText: () => 'new content' });
  });

  function createManager(): InstanceType<typeof DiffManager> {
    return new DiffManager(() => {}, new DiffContentProvider());
  }

  it('reports a permission diff the user closed without voting', async () => {
    const manager = createManager();
    const closed = vi.fn();
    manager.onDidClosePermissionDiff(closed);

    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
      permissionRequestId: 'req-1',
    });
    await manager.cancelDiff(lastOpenedRightUri() as never);

    // Deep equality on purpose: the fan-out in extension.ts consumes only the
    // request id, so a field added here without a reader would be dead weight
    // and this assertion is what stops one creeping back in.
    // （訳）あえて深い等価比較にしている。extension.ts の配信処理はリクエスト ID しか使わないので、
    // ここに読み手のいないフィールドを足しても無駄な荷物になる。このアサーションがそれの再混入を防ぐ。
    expect(closed).toHaveBeenCalledWith({ permissionRequestId: 'req-1' });
  });

  it('stays quiet for a diff that no approval is waiting on', async () => {
    const manager = createManager();
    const closed = vi.fn();
    manager.onDidClosePermissionDiff(closed);

    await manager.showDiff('/workspace/foo.ts', 'old', 'new');
    await manager.cancelDiff(lastOpenedRightUri() as never);

    expect(closed).not.toHaveBeenCalled();
  });

  it('does not echo a close the chat surface asked for', async () => {
    const manager = createManager();
    const closed = vi.fn();
    manager.onDidClosePermissionDiff(closed);

    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
      permissionRequestId: 'req-1',
    });
    const rightUri = lastOpenedRightUri();
    // closeDiff() drops the entry before the tab closes, so the
    // onDidCloseTextDocument -> cancelDiff hop that follows finds nothing.
    // （訳）closeDiff() はタブが閉じる前にエントリを削除するので、その後に続く
    // onDidCloseTextDocument -> cancelDiff の経路では何も見つからない（=二重通知しない）。
    await manager.closeDiff('/workspace/foo.ts', false, 'req-1');
    await manager.cancelDiff(rightUri as never);

    expect(closed).not.toHaveBeenCalled();
  });

  // R4-1: the IDE-mode MCP tool closes by path alone, so its close lands on a
  // diff an approval owns while the caller knows nothing about that request.
  // （訳）R4-1: IDE モードの MCP ツールはパスだけで閉じるので、呼び出し側が何も知らない承認リクエストに
  // 属する差分を閉じてしまうことがある。その場合は承認側に「閉じられた」と知らせる必要がある。
  it('reports a permission diff an id-less close took away', async () => {
    const manager = createManager();
    const closed = vi.fn();
    manager.onDidClosePermissionDiff(closed);

    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
      permissionRequestId: 'req-1',
    });
    const rightUri = lastOpenedRightUri();

    await manager.closeDiff('/workspace/foo.ts', true);
    // The entry is already gone, so this hop cannot be what reports it.
    // （訳）エントリは既に消えているので、通知したのはこの cancelDiff ではない（closeDiff 側で通知済み）。
    await manager.cancelDiff(rightUri as never);

    expect(closed).toHaveBeenCalledWith({ permissionRequestId: 'req-1' });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  // R5-2: the two cases above both pass `suppressNotification = true`, and the
  // one case that passes `false` also passes a request id, so it never reaches
  // the fire. The default arm is the one production actually sends —
  // IdeClient.disconnect() calls closeDiff(filePath) with no options and the MCP
  // closeDiff tool forwards `suppressNotification: undefined` — so gating the
  // fire on the flag instead of on the missing id went unnoticed.
  //
  // 日本語
  // R5-2: 上の 2 ケースはどちらも `suppressNotification = true` を渡し、`false` を渡す唯一のケースは
  // リクエスト ID も渡すので、通知の発火まで到達しない。本番で実際に使われるのは既定値の経路
  // （IdeClient.disconnect() はオプション無しで closeDiff(filePath) を呼び、MCP の closeDiff ツールは
  // `suppressNotification: undefined` を転送する）なので、「ID が無いこと」ではなく「フラグ」で発火を
  // 判定する誤りが見逃されていた。
  it('reports an id-less close that leaves the notification flag at its default', async () => {
    const manager = createManager();
    const closed = vi.fn();
    manager.onDidClosePermissionDiff(closed);

    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
      permissionRequestId: 'req-1',
    });

    await manager.closeDiff('/workspace/foo.ts');

    expect(closed).toHaveBeenCalledWith({ permissionRequestId: 'req-1' });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  // 【補足】承認に結びついていない差分を ID 無しで閉じても、通知は出ない。
  it('stays quiet when an id-less close matches a diff no approval owns', async () => {
    const manager = createManager();
    const closed = vi.fn();
    manager.onDidClosePermissionDiff(closed);

    await manager.showDiff('/workspace/foo.ts', 'old', 'new');

    await manager.closeDiff('/workspace/foo.ts', true);

    expect(closed).not.toHaveBeenCalled();
  });

  it('stops notifying once the manager is disposed', async () => {
    const manager = createManager();
    const closed = vi.fn();
    manager.onDidClosePermissionDiff(closed);

    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
      permissionRequestId: 'req-1',
    });
    const rightUri = lastOpenedRightUri();

    // An extension-host reload activates a second manager while the previous
    // one's listener closure still holds the torn-down provider registry.
    // （訳）拡張ホストの再読み込みでは 2 つ目のマネージャーが有効化される一方、前のマネージャーの
    // リスナーのクロージャはまだ破棄済みのプロバイダ登録を保持している。dispose 後は通知してはならない。
    manager.dispose();
    await manager.cancelDiff(rightUri as never);

    expect(closed).not.toHaveBeenCalled();
  });
});

// R3-9: the request-id binding was landed without a witness for any of its three
// halves — stored by showDiff, read back by getPermissionRequestId/hasDiff, and
// used by closeDiff to refuse a diff owned by a different approval.
//
// 日本語
// R3-9: リクエスト ID の結びつけは、その 3 つの要素のどれにも検証が無いまま導入されていた。
// showDiff による保存、getPermissionRequestId / hasDiff による読み戻し、そして closeDiff が
// 別の承認に属する差分を閉じるのを拒否するための利用である。
describe('DiffManager permission request id binding', () => {
  beforeEach(() => {
    executeCommand.mockClear();
    openTextDocument.mockResolvedValue({ getText: () => 'new content' });
  });

  function createManager(): InstanceType<typeof DiffManager> {
    return new DiffManager(() => {}, new DiffContentProvider());
  }

  it('reads back the request id the diff was opened for', async () => {
    const manager = createManager();

    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
      permissionRequestId: 'req-1',
    });
    const rightUri = lastOpenedRightUri();

    expect(manager.hasDiff(rightUri as never)).toBe(true);
    expect(manager.getPermissionRequestId(rightUri as never)).toBe('req-1');
  });

  // R5-1: the entry is keyed on the writable right side only. `qwen.diff.accept`
  // and `qwen.diff.cancel` resolve the vote through the active editor's uri,
  // which is the modified side, so keying the map on the left document would
  // silently break both — and while the uri mock rendered a `with()` copy with
  // the original's scheme and query, both sides shared one key and nothing here
  // could tell the two apart.
  //
  // 日本語
  // R5-1: エントリは書き込み可能な右側だけをキーにしている。`qwen.diff.accept` と `qwen.diff.cancel` は
  // アクティブエディタの Uri（=変更後の右側）で投票先を解決するので、Map のキーを左側にすると両方が
  // 黙って壊れる。以前は Uri のモックが `with()` のコピーに元の scheme と query を引き継いでいたため、
  // 左右が同じキーになり、このテスト群では区別できなかった。
  it('keys the diff on the writable side, not the read-only one', async () => {
    const manager = createManager();

    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
      permissionRequestId: 'req-1',
    });
    const leftUri = lastOpenedLeftUri();

    expect(manager.hasDiff(leftUri as never)).toBe(false);
    expect(manager.getPermissionRequestId(leftUri as never)).toBeUndefined();
  });

  it('leaves the request id undefined for a diff no approval owns', async () => {
    const manager = createManager();

    await manager.showDiff('/workspace/foo.ts', 'old', 'new');
    const rightUri = lastOpenedRightUri();

    expect(manager.hasDiff(rightUri as never)).toBe(true);
    expect(manager.getPermissionRequestId(rightUri as never)).toBeUndefined();
  });

  it('refuses to close a diff owned by a different approval', async () => {
    const manager = createManager();

    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
      permissionRequestId: 'req-1',
    });
    const rightUri = lastOpenedRightUri();

    await manager.closeDiff('/workspace/foo.ts', true, 'req-other');

    // Same path, different owner: the diff the other approval is waiting on
    // must survive.
    // （訳）パスは同じでも所有者が違う。別の承認が待っている差分は閉じずに残さなければならない。
    expect(manager.hasDiff(rightUri as never)).toBe(true);
  });

  // 【補足】ID が一致すれば閉じる。ID を指定しない場合はパスだけで閉じる（従来の挙動）。
  it('closes the bound diff when the ids match', async () => {
    const manager = createManager();

    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
      permissionRequestId: 'req-1',
    });
    const rightUri = lastOpenedRightUri();

    await manager.closeDiff('/workspace/foo.ts', true, 'req-1');

    expect(manager.hasDiff(rightUri as never)).toBe(false);
  });

  it('closes by path alone when no request id is given', async () => {
    const manager = createManager();

    await manager.showDiff('/workspace/foo.ts', 'old', 'new', {
      readOnly: true,
      permissionRequestId: 'req-1',
    });
    const rightUri = lastOpenedRightUri();

    await manager.closeDiff('/workspace/foo.ts', true);

    expect(manager.hasDiff(rightUri as never)).toBe(false);
  });
});
