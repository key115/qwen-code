// @vitest-environment jsdom

import { webcrypto } from 'node:crypto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { ComposerSubmitMetadata } from '../../hooks/useComposerCore';
import { createInputAnnotationsFromComposerTags } from '../../utils/composerTag';
import { useManagedFileReferences } from './use-managed-file-references';
import { encodeManagedInput } from './managed-input';

// 【補足】このファイルの役割: use-managed-file-references.ts の useManagedFileReferences フック
// （入力欄の `@` ファイル参照とファイルアップロード。ManagedSessionsPage.tsx と
// WorkspaceBindingCreator.tsx から利用）を検証するテスト。
// 1 行目の `@vitest-environment jsdom` は DOM 付き環境で実行させる指定。
// 中心となる設計: ユーザーがファイルを選択した時点で内容を読み込み、SHA-256 付きの「スナップショット」として
// 入力欄タグ（chip）の metadata に保存する。送信時（prepareInput）はファイルを読み直さず、
// スナップショットの検証（ワークスペース・セッション・scopeRevision・ハッシュ）だけを行って添付する。
// 主な検証観点:
// - ワークスペースのファイルアクセス非対応（workspace_files_unsupported）の扱いとエラー表示
// - スナップショットの完全性（BOM・CRLF・多言語文字を含む正確なバイト列）と改ざん検出
// - ワークスペース/ディレクトリ/セッションの切替後に古い参照・アップロード結果を受け付けないこと
// - 添付名の重複回避、8 MiB の入力上限、アップロードの応答喪失時の照会による整合

describe('Managed file reference snapshots', () => {
  let root: Root;
  let current: ReturnType<typeof useManagedFileReferences>;
  let provider: ManagedAgentProvider;
  let revision: string;
  // 【補足】ファイル内容。BOM（\uFEFF）・中国語・CRLF 改行を含め、変換でバイト列が変わらないことを確かめる。
  const text = '\uFEFF你好\r\nexact bytes';
  // 【補足】フックを呼んで戻り値を current に保存するだけの検証用コンポーネント。
  // cwd（作業ディレクトリ）と session（'new' は新規作成画面）を props で切り替えられる。
  function Probe({ cwd = '.', session = 'new' }) {
    current = useManagedFileReferences(
      provider,
      'client',
      {
        workspaceId: 'workspace',
        cwdRelative: cwd,
      },
      session,
    );
    return null;
  }
  async function render(cwd = '.', session = 'new') {
    await act(async () => root.render(<Probe cwd={cwd} session={session} />));
  }
  // 【補足】vi.stubGlobal でグローバルの crypto を Node.js の webcrypto に差し替え、フック内の SHA-256 計算
  // （crypto.subtle.digest）がテスト側と同じ実装で動くようにする。afterEach の unstubAllGlobals で元に戻す。
  // provider.workspaceFiles は query（ディレクトリ一覧）と read（ファイル読み込み）のモックで、
  // read は正しい sha256 付きの内容を返す。revision はサーバーのスコープの版（scopeRevision）を表し、
  // テスト途中で書き換えるとワークスペース側の変更を再現できる。
  beforeEach(async () => {
    vi.stubGlobal('crypto', webcrypto);
    root = createRoot(document.createElement('div'));
    revision = 'registered-generation';
    const sha256 = Array.from(
      new Uint8Array(
        await webcrypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(text),
        ),
      ),
      (byte) => byte.toString(16).padStart(2, '0'),
    ).join('');
    provider = {
      storageKey: 'tenant:actor',
      workspaceFiles: {
        query: vi.fn(async () => ({
          scopeRevision: revision,
          directory: '.',
          entries: [{ path: 'src/a.ts', name: 'src', kind: 'directory' }],
          truncated: false,
        })),
        read: vi.fn(async (request: { path: string }) => ({
          scopeRevision: revision,
          path: request.path,
          name: 'a.ts',
          mimeType: 'text/plain',
          text,
          byteLength: new TextEncoder().encode(text).length,
          sha256,
        })),
      },
    } as unknown as ManagedAgentProvider;
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
  // 【補足】@ 補完で path のファイルを選んだ操作を再現し、内容入りの入力欄タグを返すヘルパー。
  async function select(path = 'src/a.ts') {
    let tag;
    await act(async () => {
      tag = await current.actions!.prepareFileReference!({
        id: `file:${path}`,
        kind: 'file',
        value: path,
        serialized: `@${path}`,
        metadata: { fileKind: 'file', filePath: path },
      });
    });
    return tag!;
  }
  // 【補足】選択したタグから送信用メタデータ（inputAnnotations）を作るヘルパー。
  // `satisfies` は「この型に適合するか検査するが、推論された型はそのまま保つ」TypeScript の演算子
  // （Java には直接の対応がない。as と違い型を強制しない）。
  async function metadata() {
    const tag = await select();
    return {
      inputAnnotations: createInputAnnotationsFromComposerTags(
        '@src/a.ts explain',
        [tag],
      ),
    } satisfies ComposerSubmitMetadata;
  }

  // 【補足】下書きの変更で参照が破棄されたときのエラーは、選択し直すと消えること、
  // また別ワークスペース（cwd 変更後）では古い actions からの破棄通知を表示しないことを確認する。
  it('reports discarded references only in their original Workspace and clears the error on selection', async () => {
    await render();
    const actions = current.actions!;
    act(() => actions.onFileReferenceDiscarded!());
    expect(current.error).toBe('Draft changed; select the file again.');
    await select();
    expect(current.error).toBeUndefined();
    await render('other');
    act(() => actions.onFileReferenceDiscarded!());
    expect(current.error).toBeUndefined();
  });

  // 【補足】マウント時の疎通確認（probe）が 409 workspace_files_unsupported（CLI が古く非対応）なら、
  // ファイル操作を提供しない（actions が undefined）だけで、エラーは表示しないことを確認する。
  it('treats an unsupported file-access capability as absent actions, not an error', async () => {
    vi.mocked(provider.workspaceFiles!.query).mockRejectedValueOnce(
      Object.assign(
        new Error('Workspace file access requires an updated CLI.'),
        { status: 409, code: 'workspace_files_unsupported' },
      ),
    );
    await render();
    // The composer simply has no file actions; the refusal must not become a
    // standing alert above the editor.
    //
    // 日本語
    // 入力欄にファイル操作が無いだけであり、この拒否をエディター上部に常時表示される警告にしてはならない。
    expect(current.actions).toBeUndefined();
    expect(current.error).toBeUndefined();
  });

  // 【補足】非対応以外の失敗（503 など）は、actions を提供せずにエラーとして表示することを確認する。
  it('still reports a Workspace probe failure that is not a capability refusal', async () => {
    vi.mocked(provider.workspaceFiles!.query).mockRejectedValueOnce(
      Object.assign(new Error('Workspace storage is unavailable.'), {
        status: 503,
        code: 'workspace_files_busy',
      }),
    );
    await render();
    expect(current.actions).toBeUndefined();
    expect(current.error).toBe('Workspace storage is unavailable.');
  });

  // 【補足】同じ 409 でもコードが workspace_files_unsupported 以外なら、エラーとして表示することを確認する。
  it('still reports a 409 probe failure whose code is not the capability refusal', async () => {
    vi.mocked(provider.workspaceFiles!.query).mockRejectedValueOnce(
      Object.assign(new Error('Workspace file is unavailable.'), {
        status: 409,
        code: 'workspace_file_unavailable',
      }),
    );
    await render();
    // The suppression keys on the code, not the status: a fenced or draining
    // Workspace answers this same probe with 409 too, and must still surface.
    //
    // 日本語
    // エラー表示を抑止するかはステータスではなくコードで判定する。隔離（fenced）中や
    // 停止処理中（draining）のワークスペースもこの probe に 409 を返すので、それは表示しなければならない。
    expect(current.actions).toBeUndefined();
    expect(current.error).toBe('Workspace file is unavailable.');
  });

  // 【補足】probe が成功した後のファイル読み込みで workspace_files_unsupported が返った場合は、
  // 非対応として黙殺せず、例外とエラー表示の両方で利用者に伝えることを確認する。
  it('still surfaces an unsupported refusal after the mount probe succeeded', async () => {
    await render();
    vi.mocked(provider.workspaceFiles!.read).mockRejectedValueOnce(
      Object.assign(
        new Error('Workspace file access requires an updated CLI.'),
        { status: 409, code: 'workspace_files_unsupported' },
      ),
    );
    await act(async () => {
      await expect(
        current.actions!.prepareFileReference!({
          id: 'file:src/a.ts',
          kind: 'file',
          value: 'src/a.ts',
          serialized: '@src/a.ts',
          metadata: { fileKind: 'file', filePath: 'src/a.ts' },
        }),
      ).rejects.toThrow('Workspace file access requires an updated CLI.');
    });
    // The same code can mean the broker failed mid-request, so only the mount
    // probe may treat it as an absent capability.
    //
    // 日本語
    // 同じコードはブローカーがリクエスト途中で失敗したことも意味しうるので、
    // 「機能が無い」と扱ってよいのはマウント時の probe だけである。
    expect(current.error).toBe(
      'Workspace file access requires an updated CLI.',
    );
  });

  // 【補足】選択時に読み込んだ正確な内容がタグに保存され、下書き保存（JSON 文字列化 → 復元）を経ても
  // 送信時にファイルを読み直さず（read は 1 回だけ）、そのままテキスト添付（input_file）になることを確認する。
  it('stores exact contents in the chip, survives JSON draft persistence and submits without rereading', async () => {
    await render();
    const saved = JSON.parse(
      JSON.stringify(await metadata()),
    ) as ComposerSubmitMetadata;
    const prepared = await current.prepareInput('@src/a.ts explain', [], saved);
    expect(provider.workspaceFiles!.read).toHaveBeenCalledTimes(1);
    expect(prepared.files).toEqual([
      { name: 'a.ts', media_type: 'text/plain', text },
    ]);
    expect(prepared.text).toContain('src/a.ts');
    expect(
      (await encodeManagedInput(prepared.text, [], prepared.files)).at(-1),
    ).toEqual({
      type: 'input_file',
      name: 'a.ts',
      mime_type: 'text/plain',
      text,
    });
  });

  // 【補足】送信時にはスコープの版（scopeRevision）を確認し直し、選択後にワークスペースが変わっていれば
  // 'Workspace changed' で拒否すること、その際も新しい内容を読みに行かないことを確認する。
  it('rechecks authorization/generation but never fetches new bytes at submit time', async () => {
    await render();
    const selected = await metadata();
    revision = 'new-generation';
    await expect(
      current.prepareInput('@src/a.ts explain', [], selected),
    ).rejects.toThrow('Workspace changed');
    expect(provider.workspaceFiles!.read).toHaveBeenCalledTimes(1);
  });

  // 【補足】作業ディレクトリが変わった後の古い参照は選択し直しを求めること、
  // 保存されたスナップショットの内容が書き換えられていれば（ハッシュ不一致）'snapshot is invalid' で拒否することを確認する。
  it('requires reselection after directory changes and rejects corrupted stored snapshots', async () => {
    await render();
    const selected = await metadata();
    await render('other');
    await expect(
      current.prepareInput('@src/a.ts explain', [], selected),
    ).rejects.toThrow('select the file again');
    await render();
    const corrupted = JSON.parse(
      JSON.stringify(selected).replace('exact bytes', 'changed bytes'),
    ) as ComposerSubmitMetadata;
    await expect(
      current.prepareInput('@src/a.ts explain', [], corrupted),
    ).rejects.toThrow('snapshot is invalid');
  });

  // 【補足】タグとして選択していない、手で入力しただけの @secret.ts はただのテキストとして扱い、
  // ファイルを読まないこと（意図しないファイル送信の防止）を確認する。また、アップロード添付と
  // 参照ファイルの名前が同じ a.ts の場合は、参照側を reference-1-a.ts に改名し、プロンプトに対応表を付けることを確認する。
  it('keeps ordinary typed paths as text and disambiguates duplicate attachment basenames', async () => {
    await render();
    expect(await current.prepareInput('@secret.ts explain')).toEqual({
      text: '@secret.ts explain',
      files: [],
    });
    expect(provider.workspaceFiles!.read).not.toHaveBeenCalled();
    const prepared = await current.prepareInput(
      '@src/a.ts explain',
      [{ name: 'a.ts', media_type: 'text/plain', text: 'upload' }],
      await metadata(),
    );
    expect(prepared.files.map((file) => file.name)).toEqual([
      'a.ts',
      'reference-1-a.ts',
    ]);
    expect(prepared.text).toContain('"src/a.ts" → "reference-1-a.ts"');
  });

  // 【補足】参照ファイルを含む入力も encodeManagedInput（managed-input.ts）の 8 MiB 上限の対象になることを確認する。
  it('applies the 8 MiB encoded input bound to referenced files', async () => {
    await render();
    const prepared = await current.prepareInput(
      'prompt '.repeat(8000) + '@src/a.ts',
      [],
      {
        inputAnnotations: createInputAnnotationsFromComposerTags('@src/a.ts', [
          await select(),
        ]),
      },
    );
    await expect(
      encodeManagedInput(prepared.text, [], prepared.files),
    ).resolves.toHaveLength(2);
    await expect(
      encodeManagedInput(
        prepared.text,
        [],
        [
          ...prepared.files,
          {
            name: 'large.txt',
            media_type: 'text/plain',
            text: 'x'.repeat(8 * 1024 * 1024),
          },
        ],
      ),
    ).rejects.toThrow('8 MiB');
  });

  // 【補足】ワークスペースと作業ディレクトリが同じでも、別セッションで選択したスナップショットは受け付けないことを確認する。
  it('rejects a snapshot from another Session even with an identical Workspace context', async () => {
    await render('.', 'session-a');
    const selected = await metadata();
    await render('.', 'session-b');
    await expect(
      current.prepareInput('@src/a.ts explain', [], selected),
    ).rejects.toThrow('select the file again');
  });

  // 【補足】既存セッションでは workspaceId / cwdRelative ではなく sessionId で場所を指定して
  // query・read・upload を行うこと（作業ディレクトリはサーバーがセッションから解決する）、
  // 送信時の再確認 query も sessionId で行われることを確認する。
  it('resolves an existing Session from its ID for query, read and upload', async () => {
    const api = enableUploads();
    await render('.qwen-managed-worktrees/owned/src', 'session-a');
    expect(api.query).toHaveBeenLastCalledWith(
      { sessionId: 'session-a', directory: '.', query: '' },
      { clientId: 'client', signal: expect.any(AbortSignal) },
    );
    await select();
    expect(api.read).toHaveBeenLastCalledWith(
      {
        sessionId: 'session-a',
        path: 'src/a.ts',
        expectedScopeRevision: revision,
      },
      { clientId: 'client' },
    );
    const data = new Blob(['session upload']);
    await current.uploadTarget!.client.uploadWorkspaceFile({
      path: 'file.txt',
      data,
    });
    expect(api.upload).toHaveBeenLastCalledWith(
      {
        sessionId: 'session-a',
        path: 'file.txt',
        expectedScopeRevision: revision,
        uploadId: expect.any(String),
      },
      data,
      { clientId: 'client', signal: undefined },
    );
    const prepared = await current.prepareInput(
      '@src/a.ts explain',
      [],
      await metadata(),
    );
    expect(prepared.files[0]?.text).toBe(text);
    expect(api.query).toHaveBeenLastCalledWith(
      { sessionId: 'session-a', directory: '.', query: '' },
      { clientId: 'client' },
    );
  });

  // 【補足】選択したファイルの読み込み中は busy になり、送信（prepareInput）を拒否すること、
  // 読み込み完了後は送信できることを確認する。読み込み途中の参照を欠落させたまま送らないため。
  it('blocks submission until every selected file has finished loading', async () => {
    const read = provider.workspaceFiles!.read;
    const original = vi.mocked(read).getMockImplementation()!;
    const snapshot = await original(
      {
        workspaceId: 'workspace',
        cwdRelative: '.',
        path: 'src/a.ts',
        expectedScopeRevision: revision,
      },
      { clientId: 'client' },
    );
    let finish!: (value: typeof snapshot) => void;
    vi.mocked(read).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await render();
    let selected!: Promise<import('../../customization').WebShellComposerTag>;
    await act(async () => {
      selected = current.actions!.prepareFileReference!({
        id: 'file',
        kind: 'file',
        value: 'src/a.ts',
        serialized: '@src/a.ts',
        metadata: { fileKind: 'file', filePath: 'src/a.ts' },
      });
    });
    expect(current.busy).toBe(true);
    await expect(current.prepareInput('send now')).rejects.toThrow(
      'finish loading',
    );
    let tag!: Awaited<typeof selected>;
    await act(async () => {
      finish(snapshot);
      tag = await selected;
    });
    expect(current.busy).toBe(false);
    const prepared = await current.prepareInput('@src/a.ts', [], {
      inputAnnotations: createInputAnnotationsFromComposerTags('@src/a.ts', [
        tag,
      ]),
    });
    expect(prepared.files).toEqual([
      { name: 'a.ts', media_type: 'text/plain', text },
    ]);
  });

  // 【補足】送信時のハッシュ検証（非同期の crypto.subtle.digest）の途中でワークスペースを切り替えた場合、
  // ハッシュ計算の完了後に 'Workspace changed' で拒否することを確認する（await の後に必ず再確認する）。
  it('rejects a Workspace change while snapshot hashing is still in flight', async () => {
    await render();
    const selected = await metadata();
    let release!: (value: ArrayBuffer) => void;
    const digest = webcrypto.subtle.digest.bind(webcrypto.subtle);
    vi.stubGlobal('crypto', {
      subtle: {
        digest: vi.fn(
          () =>
            new Promise<ArrayBuffer>((resolve) => {
              release = resolve;
            }),
        ),
      },
    });
    const preparing = current
      .prepareInput('@src/a.ts explain', [], selected)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    await act(async () => {
      await Promise.resolve();
    });
    await render('other');
    release(await digest('SHA-256', new TextEncoder().encode(text)));
    expect(await preparing).toBeInstanceOf(Error);
    expect(((await preparing) as Error).message).toContain('Workspace changed');
  });

  // 【補足】prepareInput の後に呼び出し側がさらに await（添付のエンコード）している間にワークスペースが
  // 変わった場合、呼び出し側が assertCurrent() で検出できることを確認する。
  it('guards the caller after later attachment encoding awaits', async () => {
    await render();
    const captured = current;
    const prepared = await captured.prepareInput(
      '@src/a.ts explain',
      [],
      await metadata(),
    );
    await render('other');
    await encodeManagedInput(prepared.text, [], prepared.files);
    expect(() => captured.assertCurrent()).toThrow('Workspace changed');
  });

  // 【補足】255 文字近い長いファイル名を重複回避で改名しても、添付名の上限（255 文字）に収まることを確認する。
  it('keeps disambiguated long basenames inside the attachment name limit', async () => {
    const name = `${'a'.repeat(252)}.ts`;
    const read = provider.workspaceFiles!.read;
    const original = vi.mocked(read).getMockImplementation()!;
    vi.mocked(read).mockImplementationOnce(async (request, options) => ({
      ...(await original(request, options)),
      name,
    }));
    await render();
    const tag = await select(`src/${name}`);
    const prompt = tag.serialized!;
    const prepared = await current.prepareInput(
      prompt,
      [{ name, media_type: 'text/plain', text: 'upload' }],
      {
        inputAnnotations: createInputAnnotationsFromComposerTags(prompt, [tag]),
      },
    );
    expect(prepared.files[1]!.name.length).toBeLessThanOrEqual(255);
    await expect(
      encodeManagedInput(prepared.text, [], prepared.files),
    ).resolves.toHaveLength(3);
  });

  // 【補足】アップロード対応の CLI を再現するヘルパー。query の応答に maxUploadBytes（8 MiB）を追加し、
  // upload（アップロード）と queryUpload（アップロード状態の照会）のモックを provider に付ける。
  function enableUploads() {
    const api = provider.workspaceFiles!;
    const original = vi.mocked(api.query).getMockImplementation()!;
    vi.mocked(api.query).mockImplementation(async (request, options) => ({
      ...(await original(request, options)),
      maxUploadBytes: 8 * 1024 * 1024,
    }));
    api.upload = vi.fn(async (request, data) => ({
      scopeRevision: revision,
      uploadId: request.uploadId,
      path: request.path,
      sizeBytes: data.size,
      sha256: 'a'.repeat(64),
    }));
    api.queryUpload = vi.fn();
    return api;
  }

  // 【補足】provider に upload メソッドがあっても、CLI が maxUploadBytes を返さない（読み取り専用）なら
  // アップロード先（uploadTarget）を無効にすることを確認する。
  it('keeps upload disabled on a read-only CLI even when the provider has an upload method', async () => {
    const api = provider.workspaceFiles!;
    api.upload = vi.fn();
    await render();
    expect(current.actions).toBeDefined();
    expect(current.uploadTarget).toBeUndefined();
    expect(api.upload).not.toHaveBeenCalled();
  });

  // 【補足】バイナリファイル（中国語名の PDF）をアップロードし、その参照を送信すると、内容は添付せず
  // 「作業ディレクトリからの相対パス」としてプロンプトに書かれること、read を呼ばないことを確認する。
  it('uploads binary bytes and sends a scoped path without reading a text snapshot', async () => {
    const api = enableUploads();
    await render();
    const target = current.uploadTarget!;
    const data = new Blob([new Uint8Array([0, 255, 128, 1])]);
    const result = await target.client.uploadWorkspaceFile({
      path: '报告.pdf',
      data,
    });
    expect(api.upload).toHaveBeenCalledWith(
      {
        workspaceId: 'workspace',
        cwdRelative: '.',
        path: '报告.pdf',
        expectedScopeRevision: revision,
        uploadId: expect.any(String),
      },
      data,
      { clientId: 'client', signal: undefined },
    );
    const tag = target.createReference(result.path);
    const prompt = `${tag.serialized} inspect`;
    const prepared = await current.prepareInput(prompt, [], {
      inputAnnotations: createInputAnnotationsFromComposerTags(prompt, [tag]),
    });
    expect(prepared.text).toContain('paths relative to the working directory');
    expect(prepared.text).toContain('"报告.pdf"');
    expect(prepared.files).toEqual([]);
    expect(api.read).not.toHaveBeenCalled();
  });

  // 【補足】アップロード途中に別セッションへ切り替えた場合、遅れて完了したアップロードは
  // 'Workspace changed' で拒否されること、また以前のセッションで作った参照タグも新しいセッションでは
  // 送信できないことを確認する。
  it('does not admit an upload completion or restored reference into a different Session', async () => {
    const api = enableUploads();
    await render();
    const target = current.uploadTarget!;
    const result = await target.client.uploadWorkspaceFile({
      path: 'binary.pdf',
      data: new Blob(['pdf']),
    });
    const tag = target.createReference(result.path);
    const original = vi.mocked(api.upload!).getMockImplementation()!;
    let finish!: () => void;
    vi.mocked(api.upload!).mockImplementationOnce(
      (request, data, options) =>
        new Promise((resolve) => {
          finish = () => void original(request, data, options).then(resolve);
        }),
    );
    const pending = target.client
      .uploadWorkspaceFile({
        path: 'pending.pdf',
        data: new Blob(['pdf']),
      })
      .catch((error: unknown) => error);
    await render('.', 'different-session');
    finish();
    expect(await pending).toBeInstanceOf(Error);
    expect(((await pending) as Error).message).toContain('Workspace changed');
    await expect(
      current.prepareInput('@binary.pdf', [], {
        inputAnnotations: createInputAnnotationsFromComposerTags(
          '@binary.pdf',
          [tag],
        ),
      }),
    ).rejects.toThrow('Workspace changed');
  });

  // 【補足】アップロードの応答が失われた（TypeError）場合、同じアップロードを再送せず、元の uploadId で
  // queryUpload を呼んで完了状態を確認し、結果として成功を返すことを確認する（二重アップロード防止）。
  it('reconciles a lost upload response by its original ID without sending the mutation again', async () => {
    const api = enableUploads();
    await render();
    vi.mocked(api.upload!).mockRejectedValueOnce(
      new TypeError('Connection lost'),
    );
    vi.mocked(api.queryUpload!).mockImplementation(async (uploadId) => ({
      scopeRevision: revision,
      uploadId,
      state: 'completed',
      path: 'a.bin',
      sizeBytes: 1,
      sha256: 'a'.repeat(64),
    }));
    await expect(
      current.uploadTarget!.client.uploadWorkspaceFile({
        path: 'a.bin',
        data: new Blob(['a']),
      }),
    ).resolves.toMatchObject({ path: 'a.bin' });
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(api.queryUpload).toHaveBeenCalledWith(
      vi.mocked(api.upload!).mock.calls[0][0].uploadId,
      { clientId: 'client', signal: undefined },
    );
  });

  // 【補足】アップロード先に同名ファイルが既にある（409）場合はエラーとし、照会もせず、
  // そのパスを「アップロード済み」の参照として作れないことを確認する（既存ファイルを取り違えない）。
  it('never treats an occupied destination as an uploaded reference', async () => {
    const api = enableUploads();
    await render();
    vi.mocked(api.upload!).mockRejectedValueOnce(
      Object.assign(new Error('The file already exists.'), { status: 409 }),
    );
    await expect(
      current.uploadTarget!.client.uploadWorkspaceFile({
        path: 'a.bin',
        data: new Blob(['a']),
      }),
    ).rejects.toThrow('already exists');
    expect(api.queryUpload).not.toHaveBeenCalled();
    expect(() => current.uploadTarget!.createReference('a.bin')).toThrow(
      'has not completed',
    );
  });
});
