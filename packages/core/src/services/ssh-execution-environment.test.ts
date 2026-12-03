/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolNames } from '../tools/tool-names.js';
import { ToolConfirmationOutcome } from '../tools/tools.js';
import { SshExecutionEnvironment } from './ssh-execution-environment.js';

// 【補足】このファイルの役割: ssh-execution-environment.ts の SshExecutionEnvironment（SSH ワークスペースモードで
// ツール呼び出しをリモートホスト上で実行する実行環境）の単体テスト。
// ツール実行は prepare（引数検証・プレビュー作成）→ permission/confirmation（承認 UI 用の情報）→
// confirm（ユーザーの承認結果）→ execute（実行）→ release（後始末）の順に進む。
// ここでは通信層 SshWorkspaceClient をモックし、リモートのファイルを Map（files）で模擬して、
// パス変換（ローカルの anchor パス → リモートパス）、ワークスペース外の拒否、
// 「読んでから書く」制約、CAS（compare-and-swap: ハッシュ一致時のみ書き込み）、BOM/改行コードの保持、
// 出力サイズ上限、シェルのタイムアウト/承認情報などを検証する。

// 【補足】SshWorkspaceClient のメソッドを差し替えるモック。vi.hoisted で vi.mock より前に作る必要がある
// （vi.mock は import より前に巻き上げられて評価されるため）。
const transport = vi.hoisted(() => ({
  request: vi.fn(),
  execute: vi.fn(),
  dispose: vi.fn(),
}));

// 【補足】ssh-workspace.js モジュール全体を差し替える。SshWorkspaceClient は new されると上の transport の関数を
// 持つインスタンスになり、SshWorkspaceError は code を持つ簡易版の例外クラスになる。
// `readonly code: string` はコンストラクタ引数に修飾子を付けてフィールド宣言と代入を同時に行う TypeScript の省略記法。
vi.mock('./ssh-workspace.js', () => ({
  SshWorkspaceClient: class {
    request = transport.request;
    execute = transport.execute;
    dispose = transport.dispose;
  },
  SshWorkspaceError: class extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));

// 【補足】モック後のモジュールから import するので、ここで得られる SshWorkspaceError は上の簡易版クラス。
import { SshWorkspaceError } from './ssh-workspace.js';

// 【補足】共通の前提:
// - remote: リモートのワークスペース root（/srv/project）
// - anchor: ローカル側でワークスペースを表す仮のパス。ツールに anchor 配下のパスが渡されてもリモートパスに読み替える
// - files: リモートのファイル内容を模擬する Map（パス → 内容）。初期状態は CRLF の 2 行ファイル 1 つ
// - hash: リモートスクリプトと同じ 'sha256:<hex>' 形式のハッシュ
describe('SshExecutionEnvironment', () => {
  let environment: SshExecutionEnvironment;
  let files: Map<string, string>;
  const signal = new AbortController().signal;
  const remote = '/srv/project';
  const anchor = '/local/ssh/anchor';
  const remoteFile = `${remote}/file.txt`;
  let nextId = 0;
  const hash = (content: string) =>
    `sha256:${createHash('sha256').update(content).digest('hex')}`;

  // 【補足】transport.request の偽実装は、リモートスクリプトの主要操作を Map 上で再現する。
  // - read: 内容・ハッシュ・バイト数を返す（JSON 経由で複製し、本物と同じくプレーンなオブジェクトにする）
  // - write: create で既存あり→file_already_exists、replace で存在なし→path_not_found、
  //   expectedHash 不一致→hash_mismatch。いずれも通れば Map を更新
  // - glob/grep/list: 固定の結果。grep は truncated: true を返す
  // execute（シェル）は既定で 'remote output' / 終了コード 0 を返す。
  beforeEach(() => {
    vi.clearAllMocks();
    files = new Map([[remoteFile, 'first\r\nsecond\r\n']]);
    transport.request.mockImplementation(async (operation, params) => {
      const content = files.get(params.path);
      if (operation === 'read') {
        if (content === undefined)
          throw new SshWorkspaceError('path_not_found', 'path_not_found');
        return JSON.parse(
          JSON.stringify({
            content,
            hash: hash(content),
            sizeBytes: Buffer.byteLength(content),
          }),
        );
      }
      if (operation === 'write') {
        if (params.mode === 'create' && content !== undefined)
          throw new SshWorkspaceError(
            'file_already_exists',
            'file_already_exists',
          );
        if (params.mode === 'replace' && content === undefined)
          throw new SshWorkspaceError('path_not_found', 'path_not_found');
        if (params.expectedHash && params.expectedHash !== hash(content!))
          throw new SshWorkspaceError('hash_mismatch', 'hash_mismatch');
        files.set(params.path, params.content);
        return {
          created: content === undefined,
          sizeBytes: Buffer.byteLength(params.content),
          hash: hash(params.content),
        };
      }
      if (operation === 'glob')
        return { paths: [remoteFile], truncated: false };
      if (operation === 'grep')
        return { text: 'file.txt:1:first', truncated: true };
      if (operation === 'list')
        return [
          { name: 'file.txt', kind: 'file', ignored: false },
          { name: 'src', kind: 'directory', ignored: false },
        ];
      throw new Error(`Unexpected operation: ${operation}`);
    });
    transport.execute.mockResolvedValue({
      stdout: 'remote output',
      stderr: '',
      exitCode: 0,
    });
    environment = new SshExecutionEnvironment(
      { host: 'dev-host', directory: remote },
      anchor,
    );
  });

  afterEach(async () => environment.dispose());

  /** Prepares a call; `modification` (a manually edited proposal) is sent only when given. （呼び出しを準備する。`modification`（ユーザーが手動で編集した提案内容）は指定されたときだけ送る） */
  // 【補足】id は呼び出しごとの識別子で、省略時は連番。prepare で作った保留状態を後続の execute/confirm が id で参照する。
  async function prepare(
    toolName: string,
    params: Record<string, unknown>,
    id = String(nextId++),
    modification?: { oldContent: string; newContent: string },
  ) {
    const prepared = await environment.prepare(
      { id, toolName, params, ...(modification && { modification }) },
      signal,
    );
    return { id, prepared };
  }

  // 【補足】prepare → execute を一気に行うヘルパー（承認ステップを省略）。read は read_file ツールの実行。
  // read を実行すると環境が「このファイルは読み済み（ハッシュ記録）」と覚え、以後の編集・上書きが許可される。
  async function execute(toolName: string, params: Record<string, unknown>) {
    const { id } = await prepare(toolName, params);
    return environment.execute(id, signal);
  }

  async function read(filePath = remoteFile) {
    return execute(ToolNames.READ_FILE, { file_path: filePath });
  }

  // 【補足】ユーザーが「今回だけ許可（ProceedOnce）」を選んだことを模擬する。payload.newContent は
  // 承認ダイアログでユーザーがさらに内容を書き換えた場合の最終内容。
  const approve = (id: string, payload?: { newContent: string }) =>
    environment.confirm(
      id,
      ToolConfirmationOutcome.ProceedOnce,
      payload,
      signal,
    );

  /** Preparing this call must fail because the file was not read first. （ファイルを先に読んでいないので、この呼び出しの準備は失敗しなければならない） */
  const expectNeedsRead = (toolName: string, params: Record<string, unknown>) =>
    expect(prepare(toolName, params)).rejects.toThrow('Read the remote file');

  // 【補足】直近のシェル実行（コマンド 'pwd'）が指定の timeoutMs で transport.execute に渡されたことを確認する。
  const expectShellTimeout = (timeoutMs: number) =>
    expect(transport.execute).toHaveBeenLastCalledWith(
      'pwd',
      expect.objectContaining({ timeoutMs }),
    );

  /** Replaces the environment with one built from these settings. （環境を、指定した設定で作り直したものに置き換える） */
  // 【補足】outputThreshold は LLM に返す出力の文字数上限（0 は無制限）、shellDefaultTimeoutMs はシェルの既定タイムアウト。
  async function reconfigure(settings: {
    outputThreshold?: number;
    shellDefaultTimeoutMs?: number;
  }) {
    await environment.dispose();
    environment = new SshExecutionEnvironment(
      { host: 'host', directory: remote },
      anchor,
      settings,
    );
  }

  // 【補足】相対パス・リモート絶対パス・ローカル anchor 配下のパスのどれで指定しても、同じリモートファイル
  // （/srv/project/file.txt）への read 要求に変換されることを確認する。LLM はローカルの作業ディレクトリ
  // （anchor）を前提にパスを書くことがあるため、この読み替えが必要。CRLF もそのまま返る。
  it.each(['file.txt', remoteFile, `${anchor}/file.txt`])(
    'reads the same remote file for path %s without touching the anchor',
    async (filePath) => {
      const output = await read(filePath);
      expect(output.llmContent).toBe('first\r\nsecond\r\n');
      expect(transport.request).toHaveBeenCalledWith(
        'read',
        { path: remoteFile },
        expect.any(AbortSignal),
      );
      expect(output.persistedOutputFiles).toEqual([]);
    },
  );

  it.each([
    '../outside',
    '/etc/passwd',
    `${anchor}/../other/file.txt`,
    '/srv/project-other/file.txt',
    // 【補足】ワークスペース外を指すパス。'/srv/project-other' は文字列の前方一致だけで判定すると
    // '/srv/project' 配下と誤認しうる紛らわしいケース。リモートに要求を送る前に拒否されること。
  ])('rejects paths outside the workspace: %s', async (filePath) => {
    await expect(read(filePath)).rejects.toThrow('outside the SSH workspace');
    expect(transport.request).not.toHaveBeenCalled();
  });

  // 【補足】リモートで失敗（symlink_escape 等）したとき、ローカルのファイルシステムで代わりに読む等の
  // フォールバックや再試行をせず、そのままエラーにすること（要求は 1 回だけ）。
  it('keeps filesystem failures remote and never falls back', async () => {
    transport.request.mockRejectedValueOnce(
      new SshWorkspaceError('symlink_escape', 'symlink_escape'),
    );
    await expect(read()).rejects.toThrow('symlink_escape');
    expect(transport.request).toHaveBeenCalledTimes(1);
  });

  // 【補足】「読んでから編集」制約の検証。
  // 1. 一度も読んでいないファイルの edit は prepare 時点で拒否される。
  // 2. 読んだ後にリモートで内容が変わった場合も、prepare 時に「前回の読み込み以降に変更された」として拒否する。
  // LLM が古い内容を前提に編集して、他の変更を壊すのを防ぐため。
  it('requires a prior read and detects changes before preparation', async () => {
    const params = {
      file_path: remoteFile,
      old_string: 'first',
      new_string: 'edited',
    };
    await expectNeedsRead(ToolNames.EDIT, params);
    await read();
    files.set(remoteFile, 'first changed');
    await expect(prepare(ToolNames.EDIT, params)).rejects.toThrow(
      'changed since the last read',
    );
    expect(files.get(remoteFile)).toBe('first changed');
  });

  // 【補足】承認前のプレビューと実行時の CAS の検証。
  // 1. permission は 'ask'（ユーザー確認が必要）、confirmation は差分表示用の元内容/新内容を返す。
  //    skipIdeDiff: true は、ローカルに実ファイルがないので IDE の差分ビューを使わないという指定。
  // 2. new_string の '$&' がそのまま入る＝ String.prototype.replace の特殊置換パターン（$& は一致文字列）として
  //    解釈されていないことも確認している。
  // 3. 承認前はリモートの内容が変わらず、実行時の write には読み込み時のハッシュが expectedHash として付く。
  it('returns the real preview before approval and uses CAS when executing', async () => {
    await read();
    const { id } = await prepare(ToolNames.EDIT, {
      file_path: remoteFile,
      old_string: 'first',
      new_string: '$& edited',
    });
    expect(await environment.permission(id, signal)).toBe('ask');
    expect(await environment.confirmation(id, signal)).toMatchObject({
      type: 'edit',
      originalContent: 'first\r\nsecond\r\n',
      newContent: '$& edited\r\nsecond\r\n',
      skipIdeDiff: true,
    });
    expect(files.get(remoteFile)).toBe('first\r\nsecond\r\n');
    await approve(id);
    await environment.execute(id, signal);
    expect(files.get(remoteFile)).toBe('$& edited\r\nsecond\r\n');
    expect(transport.request).toHaveBeenLastCalledWith(
      'write',
      {
        path: remoteFile,
        content: '$& edited\r\nsecond\r\n',
        mode: 'replace',
        createParents: false,
        expectedHash: hash('first\r\nsecond\r\n'),
      },
      expect.any(AbortSignal),
    );
  });

  // 【補足】承認してから実行するまでの間に他者がファイルを書き換えた場合、CAS により hash_mismatch で失敗し、
  // 外部の変更が保たれること、write の再試行もしないこと（write 要求は 1 回だけ）を確認する。
  it('refuses stale writes after approval and does not retry them', async () => {
    await read();
    const { id } = await prepare(ToolNames.WRITE_FILE, {
      file_path: remoteFile,
      content: 'proposal',
    });
    await approve(id);
    files.set(remoteFile, 'external write');
    await expect(environment.execute(id, signal)).rejects.toThrow(
      'hash_mismatch',
    );
    expect(files.get(remoteFile)).toBe('external write');
    expect(
      transport.request.mock.calls.filter(
        ([operation]) => operation === 'write',
      ),
    ).toHaveLength(1);
  });

  // 【補足】存在しないファイルへの write_file は読み込み不要で、プレビューの originalContent は null。
  // 実行は排他的作成（mode: 'create'）なので、プレビュー後に誰かが同名ファイルを作っていたら
  // file_already_exists で失敗し、相手のファイルを上書きしない（競合状態 race condition の防止）。
  it('uses exclusive creation for new files, including races after preview', async () => {
    const { id } = await prepare(ToolNames.WRITE_FILE, {
      file_path: `${remote}/new.txt`,
      content: 'mine',
    });
    expect(await environment.confirmation(id, signal)).toMatchObject({
      originalContent: null,
      newContent: 'mine',
    });
    files.set(`${remote}/new.txt`, 'someone else');
    await expect(environment.execute(id, signal)).rejects.toThrow(
      'file_already_exists',
    );
    expect(files.get(`${remote}/new.txt`)).toBe('someone else');
  });

  // 【補足】anchor 配下のパスで新規作成しても、ローカル（anchor）ではなくリモートに作られ、
  // 指定された内容（BOM・CRLF を含む）がそのまま書かれることを確認する。
  it('creates new files remotely and preserves UTF-8 BOM and line endings', async () => {
    const content = '\uFEFFhello\r\nworld\r\n';
    await execute(ToolNames.WRITE_FILE, {
      file_path: `${anchor}/new.txt`,
      content,
    });
    expect(files.get(`${remote}/new.txt`)).toBe(content);
    expect(files.has(`${anchor}/new.txt`)).toBe(false);
    expect((await read(`${remote}/new.txt`)).llmContent).toBe(content);
  });

  // 【補足】既存ファイルが BOM 付き・CRLF の場合、LLM が LF/CRLF どちらの改行で old_string/new_string を書いても
  // 複数行の一致が成立し、結果は元の BOM と CRLF を保つこと。write_file で LF の内容を渡しても、
  // 既存ファイルの BOM と改行コードに合わせて書かれることも確認する。
  it.each(['\n', '\r\n'])(
    'matches multiline edits with %j arguments and preserves BOM/CRLF',
    async (ending) => {
      const file = `${remote}/crlf.txt`;
      files.set(file, '\uFEFFalpha\r\nbeta\r\ngamma\r\n');
      await read(file);
      await execute(ToolNames.EDIT, {
        file_path: file,
        old_string: ['alpha', 'beta'].join(ending),
        new_string: ['alpha', 'changed'].join(ending),
      });
      expect(files.get(file)).toBe('\uFEFFalpha\r\nchanged\r\ngamma\r\n');
      await execute(ToolNames.WRITE_FILE, {
        file_path: file,
        content: 'red\ngreen\n',
      });
      expect(files.get(file)).toBe('\uFEFFred\r\ngreen\r\n');
    },
  );

  // 【補足】read の結果（BOM 込み）をそのまま old_string に使い、new_string にも BOM を付けて全体置換しても、
  // BOM が二重にならないこと（結果は BOM 1 つ + CRLF）。
  it('accepts a whole-file edit copied from a BOM read without duplicating the BOM', async () => {
    const file = `${remote}/bom.txt`;
    const content = '\uFEFFalpha\r\nbeta\r\n';
    files.set(file, content);
    await read(file);
    await execute(ToolNames.EDIT, {
      file_path: file,
      old_string: content,
      new_string: '\uFEFFchanged\n',
    });
    expect(files.get(file)).toBe('\uFEFFchanged\r\n');
  });

  // 【補足】逆に LF のファイルに CRLF の引数で編集しても、一致が成立し、結果は LF のまま保たれること。
  it('preserves an existing LF file when replacement arguments contain CRLF', async () => {
    const file = `${remote}/lf.txt`;
    files.set(file, 'alpha\nbeta\n');
    await read(file);
    await execute(ToolNames.EDIT, {
      file_path: file,
      old_string: 'alpha\r\nbeta',
      new_string: 'changed\r\nlines',
    });
    expect(files.get(file)).toBe('changed\nlines\n');
  });

  // 【補足】ユーザーが手動編集した提案（modification）や承認時の最終内容（payload）が LF で書かれていても、
  // 元ファイルの BOM と CRLF に合わせて正規化されてから表示・書き込みされることを確認する。
  it('keeps BOM and CRLF for manually edited proposals and confirmation payloads', async () => {
    files.set(remoteFile, '\uFEFFfirst\r\nsecond\r\n');
    await read(remoteFile);
    const { id } = await prepare(
      ToolNames.EDIT,
      { file_path: remoteFile, old_string: 'first', new_string: 'proposal' },
      'formatted-modification',
      {
        oldContent: '\uFEFFfirst\r\nsecond\r\n',
        newContent: 'manual\nproposal\n',
      },
    );
    expect(await environment.confirmation(id, signal)).toMatchObject({
      newContent: '\uFEFFmanual\r\nproposal\r\n',
    });
    await approve(id, { newContent: '\uFEFFfinal\ncontent\n' });
    await environment.execute(id, signal);
    expect(files.get(remoteFile)).toBe('\uFEFFfinal\r\ncontent\r\n');
  });

  // 【補足】手動編集の優先順位: LLM の new_string より modification.newContent が、さらにそれより
  // 承認時の payload.newContent が優先され、最終的に書き込まれるのは承認時の内容であること。
  it('honors manually edited proposals and confirmation payloads', async () => {
    await read();
    const { id } = await prepare(
      ToolNames.EDIT,
      { file_path: remoteFile, old_string: 'first', new_string: 'proposal' },
      'modified',
      { oldContent: 'first\r\nsecond\r\n', newContent: 'manually edited' },
    );
    expect(await environment.confirmation(id, signal)).toMatchObject({
      originalContent: 'first\r\nsecond\r\n',
      newContent: 'manually edited',
    });
    await approve(id, { newContent: 'final reviewed content' });
    await environment.execute(id, signal);
    expect(files.get(remoteFile)).toBe('final reviewed content');
  });

  // 【補足】modified_by_user: true（ユーザーが変更した印）を付けても「読んでから書く」制約は回避できない。
  it('does not allow modified_by_user to bypass prior reading', async () => {
    await expectNeedsRead(ToolNames.WRITE_FILE, {
      file_path: remoteFile,
      content: 'overwrite',
      modified_by_user: true,
    });
  });

  // 【補足】old_string が複数箇所に一致する場合は曖昧なので拒否し、replace_all: true のときだけ全置換する。
  it('requires unique edit matches unless replace_all is requested', async () => {
    files.set(remoteFile, 'same same');
    await read();
    const params = {
      file_path: remoteFile,
      old_string: 'same',
      new_string: 'new',
    };
    await expect(prepare(ToolNames.EDIT, params)).rejects.toThrow(
      'multiple locations',
    );
    await execute(ToolNames.EDIT, { ...params, replace_all: true });
    expect(files.get(remoteFile)).toBe('new new');
  });

  // 【補足】大きなファイルを offset/limit で一部だけ読んだ場合でも「読み済み」と扱い、編集できること。
  // 読み込み時に返る 1 行は 'target line\r'（行は LF で分割されるので CR が残る）。
  // 編集は読んでいない部分（先頭 3000 行や末尾）を保ったまま行われ、expectedHash はファイル全体のハッシュになる。
  it('allows editing large files after a paginated read while preserving unseen content', async () => {
    const prefix = 'first line\r\n'.repeat(3000);
    const original = `${prefix}target line\r\nlast line\r\n`;
    files.set(remoteFile, original);
    expect(
      (
        await execute(ToolNames.READ_FILE, {
          file_path: remoteFile,
          offset: 3000,
          limit: 1,
        })
      ).llmContent,
    ).toBe('target line\r');
    await execute(ToolNames.EDIT, {
      file_path: remoteFile,
      old_string: 'target line',
      new_string: 'updated line',
    });
    expect(files.get(remoteFile)).toBe(
      `${prefix}updated line\r\nlast line\r\n`,
    );
    expect(transport.request).toHaveBeenLastCalledWith(
      'write',
      expect.objectContaining({ expectedHash: hash(original) }),
      expect.any(AbortSignal),
    );
  });

  // 【補足】40,000 文字のファイルを読むと、LLM に返す内容は 25,000 文字未満に切り詰められ 'truncated' と表示される
  // （コンテキストウィンドウの浪費を防ぐ）。outputBudgetApplied で切り詰め済みを示し、リモートには
  // 結果ファイルを保存できないので resultFilePaths は空。切り詰められても「読み済み」扱いで上書きできること。
  it('bounds large read output and retains prior-read protection for overwrites', async () => {
    files.set(remoteFile, 'x'.repeat(40_000));
    const output = await read();
    expect(String(output.llmContent).length).toBeLessThan(25_000);
    expect(output.llmContent).toContain('truncated');
    expect(output.outputBudgetApplied).toBe(true);
    expect(output.resultFilePaths).toEqual([]);
    await execute(ToolNames.WRITE_FILE, {
      file_path: remoteFile,
      content: 'overwrite',
    });
    expect(files.get(remoteFile)).toBe('overwrite');
  });

  it('declares the raw size unknown when its bound cuts the body', async () => {
    // The environment bounds every result body itself; a cut body must not be
    // offered to the scheduler as its own pre-reduction size (#13652 R5-1).
    //
    // 日本語
    // この実行環境はすべての結果本文を自前で上限内に切り詰める。切り詰めた本文を、
    // 「縮小前の元サイズ」としてスケジューラー（scheduler）に渡してはならない（#13652 R5-1）。
    // 【補足】切り詰めなし → rawOutputSize/truncatedByProducer とも未設定。切り詰めあり → rawOutputSize は null
    // （元サイズ不明）、truncatedByProducer は true。スケジューラー（coreToolScheduler）はこれらを見て
    // 二重の切り詰めや誤ったサイズ表示を避ける。
    const intact = await read();
    expect(intact.rawOutputSize).toBeUndefined();
    expect(intact.truncatedByProducer).toBeUndefined();

    files.set(remoteFile, 'x'.repeat(40_000));
    const cut = await read();
    expect(cut.llmContent).toContain('truncated');
    expect(cut.rawOutputSize).toBeNull();
    // The size is gone but the cut is known (#14742).
    // サイズは失われたが、切り詰めが行われたことは分かる（#14742）。
    expect(cut.truncatedByProducer).toBe(true);
  });

  // 【補足】シェルツールの検証。
  // 1. 作業ディレクトリ（anchor/src）はリモートパス（remote/src）に変換され、timeout はそのまま timeoutMs になる。
  // 2. 承認情報は type: 'exec'。
  // 3. ストリーミング出力: transport からの断片 'progress'、' complete' が、onOutput には「累積した全文」
  //    （'progress' → 'progress complete'）として通知される。
  // 4. 終了コード 2 はエラー扱い（output.error）にせず、LLM 向け本文に終了コード・stdout・stderr を含める。
  // 5. シェルはどのファイルでも変更しうるので、実行後は全ての「読み済み」記録が消え、再読込が必要になる。
  it('routes shell cwd and streaming output to SSH and clears prior-read rights', async () => {
    await read();
    transport.execute.mockImplementationOnce(async (_command, options) => {
      options.onOutput?.('progress');
      options.onOutput?.(' complete');
      return { stdout: 'done', stderr: 'warning', exitCode: 2 };
    });
    const { id } = await prepare(ToolNames.SHELL, {
      command: 'pwd',
      directory: `${anchor}/src`,
      is_background: false,
      timeout: 2000,
    });
    expect(await environment.permission(id, signal)).toBe('ask');
    expect(await environment.confirmation(id, signal)).toMatchObject({
      type: 'exec',
      command: 'pwd',
    });
    const onOutput = vi.fn();
    const output = await environment.execute(id, signal, onOutput);
    expect(transport.execute).toHaveBeenCalledWith(
      'pwd',
      expect.objectContaining({ directory: `${remote}/src`, timeoutMs: 2000 }),
    );
    expect(onOutput.mock.calls).toEqual([['progress'], ['progress complete']]);
    expect(output.error).toBeUndefined();
    expect(output.llmContent).toContain('Exit code: 2');
    expect(output.llmContent).toContain('done');
    expect(output.llmContent).toContain('warning');
    await expectNeedsRead(ToolNames.WRITE_FILE, {
      file_path: remoteFile,
      content: 'overwrite',
    });
  });

  // 【補足】timeout 指定なしなら、ローカルのシェルツールと同じ既定値 2 分（120,000ms）を使う。
  it('uses the normal two-minute foreground shell timeout by default', async () => {
    await execute(ToolNames.SHELL, { command: 'pwd' });
    expectShellTimeout(120_000);
  });

  // 【補足】glob/grep/ls ツールがリモート要求に変換されることの検証。grep は path 省略時に root、
  // caseSensitive は既定で false として送られる。リモートが truncated: true を返すと本文に 'Search truncated' が付く。
  // ls の結果は 1 行 1 エントリで、ディレクトリには '[DIR] ' が付く。
  it('forwards search options and directory listings without local lookups', async () => {
    expect(
      (await execute(ToolNames.GLOB, { pattern: '**/*.txt' })).llmContent,
    ).toBe(remoteFile);
    expect(
      (
        await execute(ToolNames.GREP, {
          pattern: 'first',
          glob: '*.txt',
          limit: 5,
        })
      ).llmContent,
    ).toContain('Search truncated');
    expect(transport.request).toHaveBeenLastCalledWith(
      'grep',
      {
        path: remote,
        pattern: 'first',
        caseSensitive: false,
        glob: '*.txt',
        limit: 5,
      },
      expect.any(AbortSignal),
    );
    expect((await execute(ToolNames.LS, { path: remote })).llmContent).toBe(
      'file.txt\n[DIR] src',
    );
  });

  it.each([
    [ToolNames.SHELL, { command: 'pwd', is_background: true }],
    [ToolNames.SHELL, { command: 'pwd', timeout: 0 }],
    [ToolNames.READ_FILE, { file_path: 'file.txt', pages: '1-3' }],
    [ToolNames.LS, { path: remote, ignore: ['*.txt'] }],
    [ToolNames.NOTEBOOK_EDIT, {}],
    [ToolNames.TASK_STOP, {}],
    // 【補足】SSH モードで未対応の機能: バックグラウンド実行、タイムアウトなし（timeout: 0）、PDF 等のページ指定、
    // ls の ignore、ノートブック編集、タスク停止。黙って無視せず、リモートに何も送る前に prepare で例外にする。
  ])('rejects unsupported options for %s', async (toolName, params) => {
    await expect(
      prepare(toolName as string, params as Record<string, unknown>),
    ).rejects.toThrow();
    expect(transport.request).not.toHaveBeenCalled();
    expect(transport.execute).not.toHaveBeenCalled();
  });

  // 【補足】実行中のシェルコマンドがある状態で dispose すると、transport に渡した AbortSignal が中断され、
  // 「リモートの状態は不確実」というメッセージのエラーがそのまま呼び出し元に届くこと、再実行しないこと、
  // transport.dispose も呼ばれることを確認する。偽 execute は abort イベントを受けたら reject する Promise を返す。
  it('cancels an active SSH command on disposal and preserves uncertain status', async () => {
    transport.execute.mockImplementationOnce(
      (_command, options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () =>
            reject(
              new SshWorkspaceError(
                'cancelled',
                'The remote command may still be running; its status is uncertain.',
              ),
            ),
          );
        }),
    );
    const { id } = await prepare(ToolNames.SHELL, { command: 'sleep 100' });
    const executing = environment.execute(id, signal);
    const rejected = executing.catch((error: unknown) => error);
    await environment.dispose();
    expect(await rejected).toMatchObject({
      message: expect.stringContaining('status is uncertain'),
    });
    expect(transport.execute).toHaveBeenCalledTimes(1);
    expect(transport.dispose).toHaveBeenCalled();
  });

  // 【補足】ライフサイクル関連をまとめて検証する。
  // 1. invalidateReadCache([パス]) で指定ファイルの「読み済み」記録が消える（anchor パス指定でも有効）。
  // 2. confirm で Cancel すると保留状態が破棄され、その id で execute すると 'Unknown SSH tool'。
  // 3. release でも同様に保留状態が破棄される。
  // 4. 既に中断済みの signal で prepare すると失敗する。
  // 5. dispose 後は transport も破棄され、以後の操作は 'disposed' で失敗する。
  it('honors cancellation, cache invalidation, release and disposal', async () => {
    await read();
    await environment.invalidateReadCache([`${anchor}/file.txt`]);
    await expectNeedsRead(ToolNames.WRITE_FILE, {
      file_path: remoteFile,
      content: 'overwrite',
    });
    const { id } = await prepare(ToolNames.SHELL, { command: 'pwd' });
    await environment.confirm(
      id,
      ToolConfirmationOutcome.Cancel,
      undefined,
      signal,
    );
    await expect(environment.execute(id, signal)).rejects.toThrow(
      'Unknown SSH tool',
    );
    const released = await prepare(ToolNames.READ_FILE, {
      file_path: 'file.txt',
    });
    await environment.release(released.id, signal);
    await expect(environment.execute(released.id, signal)).rejects.toThrow(
      'Unknown SSH tool',
    );
    const controller = new AbortController();
    controller.abort();
    await expect(
      environment.prepare(
        {
          id: 'aborted',
          toolName: ToolNames.READ_FILE,
          params: { file_path: 'file.txt' },
        },
        controller.signal,
      ),
    ).rejects.toThrow();
    await environment.dispose();
    expect(transport.dispose).toHaveBeenCalled();
    await expect(read()).rejects.toThrow('disposed');
  });
  // 【補足】出力上限の設定値の検証。0 は無制限で全文を返す。2500 なら約 2,500 文字に切り詰めるが、
  // 先頭（head）と末尾（tail）の両方を残す（エラーメッセージ等は末尾に出やすいため）。
  it.each([0, 2500])(
    'honors the configured output threshold %s and retains the tail',
    async (outputThreshold) => {
      await reconfigure({ outputThreshold });
      const content = 'head' + 'x'.repeat(20_000) + 'tail';
      files.set(remoteFile, content);
      const output = await read();
      expect(String(output.llmContent)).toContain('head');
      expect(String(output.llmContent)).toContain('tail');
      if (outputThreshold === 0) expect(output.llmContent).toBe(content);
      else {
        expect(String(output.llmContent).length).toBeLessThan(2700);
        expect(output.llmContent).toContain('truncated');
      }
    },
  );

  // 【補足】設定のシェル既定タイムアウト（0 はタイムアウトなし、45 秒）が使われ、呼び出し時の timeout 指定があれば
  // そちらが優先されることを確認する。
  it.each([0, 45_000])(
    'uses the configured shell deadline %s unless the call overrides it',
    async (shellDefaultTimeoutMs) => {
      await reconfigure({ shellDefaultTimeoutMs });
      await execute(ToolNames.SHELL, { command: 'pwd' });
      expectShellTimeout(shellDefaultTimeoutMs);
      await execute(ToolNames.SHELL, { command: 'pwd', timeout: 1000 });
      expectShellTimeout(1000);
    },
  );

  // 【補足】不正な設定値（負数・小数・setTimeout の上限 2^31-1 を超える値）は無視し、既定の 2 分に戻す。
  it.each([-5000, 0.5, 2_147_483_648])(
    'falls back to the normal shell deadline for an invalid setting %s',
    async (shellDefaultTimeoutMs) => {
      await reconfigure({ shellDefaultTimeoutMs });
      await execute(ToolNames.SHELL, { command: 'pwd' });
      expectShellTimeout(120_000);
    },
  );

  // 【補足】承認ダイアログに表示するルートコマンドの抽出。'FOO=1' のような環境変数代入を読み飛ばし、
  // && で連結された各コマンドの先頭（npm, git）を列挙する。
  it('extracts compound command roots after environment assignments for approval', async () => {
    const { id } = await prepare(ToolNames.SHELL, {
      command: 'FOO=1 npm test && git status',
    });
    expect(await environment.confirmation(id, signal)).toMatchObject({
      rootCommand: 'npm, git',
    });
  });

  // 【補足】承認時に「常に許可」用の権限ルール候補（'Bash(npm install)'、'Bash(npm run *)'）をコマンドごとに提示し、
  // ルートコマンドは重複を除いて 'npm' 1 つになること。$(whoami) のようなコマンド置換を含む場合は、
  // ローカルと共通のシェル警告に加えて、SSH ホスト上で実行される旨の警告も表示されること。
  it('offers reusable per-command rules and retains both shell and SSH warnings', async () => {
    const { id } = await prepare(ToolNames.SHELL, {
      command: 'npm install && npm run build',
    });
    expect(await environment.confirmation(id, signal)).toMatchObject({
      rootCommand: 'npm',
      permissionRules: ['Bash(npm install)', 'Bash(npm run *)'],
    });
    const substitution = await prepare(ToolNames.SHELL, {
      command: 'echo $(whoami)',
    });
    expect(
      await environment.confirmation(substitution.id, signal),
    ).toMatchObject({
      warnings: expect.arrayContaining([
        expect.stringContaining('command substitution'),
        expect.stringContaining('SSH host'),
      ]),
    });
  });

  // 【補足】invalidateReadCache() を引数なしで呼ぶと、全ファイルの「読み済み」記録が消える。
  it('invalidates every prior read when no paths are supplied', async () => {
    await read();
    await environment.invalidateReadCache();
    await expectNeedsRead(ToolNames.WRITE_FILE, {
      file_path: 'file.txt',
      content: 'bad',
    });
  });
  // 【補足】手動編集まわりの検証。
  // 1. modification.oldContent（ユーザーが編集を始めた時点の内容）が現在のリモート内容と違えば、
  //    読み込みハッシュが有効でも「編集中にファイルが変わった」として拒否する。
  // 2. read_file のように手動編集に対応しないツールに modification を付けると拒否する。
  // 3. modificationContent() は、エディタで手動編集を始める際の「現在の内容」と「提案内容」を返す
  //    （CRLF も保持）。対応しないツールでは拒否する。
  it('rejects a stale manual proposal independently of the current read hash', async () => {
    await read();
    await expect(
      prepare(
        ToolNames.WRITE_FILE,
        { file_path: 'file.txt', content: 'proposal' },
        'manual',
        {
          oldContent: 'stale rendered preview',
          newContent: 'manual replacement',
        },
      ),
    ).rejects.toThrow('file changed while modifying');
    expect(files.get(remoteFile)).toBe('first\r\nsecond\r\n');
    await expect(
      prepare(ToolNames.READ_FILE, { file_path: 'file.txt' }, 'manual-read', {
        oldContent: '',
        newContent: '',
      }),
    ).rejects.toThrow('does not support modification');
    expect(
      await environment.modificationContent(
        ToolNames.EDIT,
        { file_path: 'file.txt', old_string: 'first', new_string: 'revised' },
        signal,
      ),
    ).toEqual({
      current: 'first\r\nsecond\r\n',
      proposed: 'revised\r\nsecond\r\n',
    });
    await expect(
      environment.modificationContent(
        ToolNames.READ_FILE,
        { file_path: 'file.txt' },
        signal,
      ),
    ).rejects.toThrow('does not support modification');
  });
});
