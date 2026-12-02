import { useEffect, useMemo, useRef, useState } from 'react';
import type { AtMentionWorkspaceActions } from '../../hooks/useAtMentionSources';
import type { ComposerSubmitMetadata } from '../../hooks/useComposerCore';
import type { WebShellComposerTag } from '../../customization';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { PromptFile } from '../../adapters/promptTypes';
import {
  useManagedFileUpload,
  type ManagedUploadReference,
} from './use-managed-file-upload';

// 【補足】このファイルの役割: Managed セッション（または新規セッション作成画面）の入力欄で、
// `@` によるワークスペースファイル参照（一覧・検索・内容の読み込み）とファイルアップロードを提供する
// React フック useManagedFileReferences を定義する。
// 主な呼び出し元: ManagedSessionsPage.tsx（既存セッション）、WorkspaceBindingCreator.tsx（sessionId='new' の新規作成）。
// 戻り値:
// - actions: 入力欄の @ メンション機能（hooks/useAtMentionSources.ts）に渡すワークスペース操作
// - uploadTarget: use-managed-file-upload.ts のアップロード機能
// - prepareInput: 送信直前に、選択されたファイル参照をテキスト添付ファイルへ変換し、プロンプト末尾に
//   「どのパスがどの添付か」の説明を付ける
// - busy / error / assertCurrent: 読み込み中表示・エラー表示・ワークスペース変更検出
// 【補足】source は「どの接続・ワークスペース・セッションで取得したか」を表す文字列キー。
// これが変わった（ワークスペースが切り替わった）後に古い参照を送信しないよう、各所で照合する。

// 【補足】読み込んだファイル内容のスナップショット。入力欄タグの metadata.managedFile として保持され、
// 送信時に prepareInput で検証・添付される。sha256 は内容の改ざん・破損検出に使う。
interface Snapshot {
  version: 1;
  source: string;
  scopeRevision: string;
  path: string;
  name: string;
  text: string;
  sha256: string;
}

// 【補足】unknown をオブジェクトとして安全に扱うヘルパー（配列・null・プリミティブなら空オブジェクト）。
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// Some deployments cannot serve Workspace file references at all: the runtime
// broker's CLI predates the workspaceFiles handshake, or the storage kind does
// not support references. The mount probe treats that as an absent capability
// and reports nothing; a refusal later in the Session still surfaces, because
// the same code also covers a broker that failed mid-request.
//
// 日本語
// 一部のデプロイではワークスペースのファイル参照をまったく提供できない: ランタイムブローカーの CLI が
// workspaceFiles ハンドシェイクより古い、またはストレージ種別が参照をサポートしていない場合である。
// マウント時の疎通確認（probe）はこれを「機能が無い」とみなして何も報告しない。一方、セッション中の
// 後からの拒否は表面化させる。同じコードがリクエスト途中で失敗したブローカーにも使われるためである。
function isFileAccessUnsupported(error: unknown): boolean {
  return object(error).code === 'workspace_files_unsupported';
}

// 【補足】引数:
// - workspace: 対象ワークスペース（ID・作業ディレクトリ相対パス・コンテキストのリビジョン・状態）
// - sessionId: 既存セッション ID。省略時は 'new'（新規作成画面）で、その場合は
//   workspaceId + cwdRelative でファイル API を呼び、既存セッションなら sessionId で呼ぶ
export function useManagedFileReferences(
  provider: ManagedAgentProvider,
  clientId: string,
  workspace:
    | {
        workspaceId: string;
        cwdRelative: string;
        contextRevision?: number;
        state?: string;
      }
    | undefined,
  sessionId = 'new',
) {
  const workspaceId = workspace?.workspaceId;
  const cwdRelative = workspace?.cwdRelative;
  const source = JSON.stringify([
    provider.storageKey,
    clientId,
    workspaceId,
    cwdRelative,
    workspace?.contextRevision,
    workspace?.state,
    sessionId,
  ]);
  // 【補足】active: マウント中か。currentSource: 最新の source。非同期処理の完了時にこれらと比較し、
  // アンマウント後や切り替え後の結果を state に反映しないようにする。
  // pendingReads: source ごとの読み込み中件数（送信前に読み込み完了を待たせるため）。
  const active = useRef(false);
  const currentSource = useRef(source);
  currentSource.current = source;
  const [ready, setReady] = useState<string>();
  const [uploadScope, setUploadScope] = useState<{
    source: string;
    scopeRevision: string;
    maxUploadBytes: number;
  }>();
  const pendingReads = useRef(new Map<string, number>());
  const [busySource, setBusySource] = useState<string>();
  const [failure, setFailure] = useState<{ source: string; message: string }>();
  const api = provider.workspaceFiles;
  // 【補足】@ メンション用のワークスペース操作一式。ワークスペースが ready でなければ undefined。
  // revision はクロージャ内に保持する「最後に確認したスコープリビジョン」で、ファイル読み込み時に
  // expectedScopeRevision として送り、一覧取得後にワークスペースが変化していないことをサーバーで検証させる。
  const actions = useMemo<AtMentionWorkspaceActions | undefined>(() => {
    if (
      !api ||
      !workspaceId ||
      !cwdRelative ||
      (workspace?.state && workspace.state !== 'ready')
    )
      return undefined;
    let revision: string | undefined;
    // 【補足】エラーを state に記録してから再送出する。戻り値型 never は「必ず例外を投げて戻らない」ことを表す。
    function report(error: unknown): never {
      if (active.current && currentSource.current === source)
        setFailure({
          source,
          message: error instanceof Error ? error.message : String(error),
        });
      throw error;
    }
    // 【補足】ディレクトリ一覧・検索の共通処理。成功したら scopeRevision と最大アップロードサイズを記録する。
    async function query(
      directory: string,
      query: string,
      signal?: AbortSignal,
    ) {
      try {
        const result = await api!.query(
          {
            ...(sessionId === 'new'
              ? { workspaceId: workspaceId!, cwdRelative: cwdRelative! }
              : { sessionId }),
            directory,
            query,
          },
          { clientId, signal },
        );
        if (!active.current || currentSource.current !== source)
          throw new Error('Workspace changed; select the file again.');
        revision = result.scopeRevision;
        setUploadScope({
          source,
          scopeRevision: result.scopeRevision,
          maxUploadBytes: result.maxUploadBytes ?? 0,
        });
        return result;
      } catch (error) {
        if (signal?.aborted) throw error;
        return report(error);
      }
    }
    return {
      scopeKey: source,
      filesOnly: true,
      onFileReferenceDiscarded() {
        if (active.current && currentSource.current === source)
          setFailure({
            source,
            message: 'Draft changed; select the file again.',
          });
      },
      async listDirectory(directory, options) {
        const page = await query(directory, '', options?.signal);
        return {
          kind: 'list',
          path: directory,
          entries: page.entries.map((entry) => ({
            name: entry.name,
            kind: entry.kind,
            ignored: false,
          })),
          truncated: page.truncated,
        };
      },
      async searchWorkspaceFiles(search, signal) {
        return (await query('.', search, signal)).entries.map(
          (entry) => entry.path,
        );
      },
      // 【補足】ユーザーがファイルを選択したときに呼ばれ、ファイル内容を読み込んでタグの metadata に
      // スナップショット（managedFile）として格納する。読み込み中件数を増減し、busy 表示を制御する。
      async prepareFileReference(tag: WebShellComposerTag) {
        pendingReads.current.set(
          source,
          (pendingReads.current.get(source) ?? 0) + 1,
        );
        setBusySource(source);
        try {
          const path = object(tag.metadata)['filePath'];
          if (
            typeof path !== 'string' ||
            object(tag.metadata)['fileKind'] !== 'file'
          )
            throw new Error('Choose a Workspace text file.');
          if (!revision) await query('.', '');
          const snapshot = await api.read(
            {
              ...(sessionId === 'new'
                ? { workspaceId, cwdRelative }
                : { sessionId }),
              path,
              expectedScopeRevision: revision!,
            },
            { clientId },
          );
          if (!active.current || currentSource.current !== source)
            throw new Error('Workspace changed; select the file again.');
          setFailure(undefined);
          const managedFile: Snapshot = {
            version: 1,
            source,
            scopeRevision: snapshot.scopeRevision,
            path: snapshot.path,
            name: snapshot.name,
            text: snapshot.text,
            sha256: snapshot.sha256,
          };
          return {
            ...tag,
            metadata: { fileKind: 'file', filePath: path, managedFile },
          };
        } catch (error) {
          revision = undefined;
          return report(error);
        } finally {
          const remaining = (pendingReads.current.get(source) ?? 1) - 1;
          if (remaining) pendingReads.current.set(source, remaining);
          else {
            pendingReads.current.delete(source);
            if (active.current && currentSource.current === source)
              setBusySource((current) =>
                current === source ? undefined : current,
              );
          }
        }
      },
    };
  }, [
    api,
    workspaceId,
    cwdRelative,
    source,
    clientId,
    workspace?.state,
    sessionId,
  ]);

  // 【補足】マウント時・source 変更時にルートディレクトリの一覧取得で疎通確認（probe）を行い、
  // 成功したら ready にして actions を公開する。
  useEffect(() => {
    const controller = new AbortController();
    active.current = true;
    setReady(undefined);
    setFailure(undefined);
    if (actions?.listDirectory)
      void actions
        .listDirectory('.', { signal: controller.signal })
        .then(() => {
          if (!controller.signal.aborted) setReady(source);
        })
        .catch((error: unknown) => {
          // The probe is the only path that treats this code as an absent
          // capability. Clearing the failure it just recorded keeps the
          // composer clean; the same code on a later read still surfaces.
          // このコードを「機能が無い」として扱うのは probe だけである。probe が直前に記録した失敗を消すことで
          // 入力欄をきれいに保つ。後の読み込みで同じコードが返った場合は引き続き表面化する。
          if (!controller.signal.aborted && isFileAccessUnsupported(error))
            setFailure(undefined);
        });
    return () => {
      active.current = false;
      controller.abort();
    };
  }, [actions, source]);

  // 【補足】probe 成功かつ一覧取得でスコープ情報が得られた場合にのみアップロード先を有効にする。
  const uploadTarget = useManagedFileUpload(
    provider,
    clientId,
    ready === source &&
      uploadScope?.source === source &&
      workspaceId &&
      cwdRelative
      ? {
          ...uploadScope,
          ...(sessionId === 'new'
            ? { workspaceId, cwdRelative }
            : { sessionId }),
        }
      : undefined,
  );

  function assertCurrent() {
    if (!active.current || currentSource.current !== source)
      throw new Error('Workspace changed; select the file again.');
  }

  // 【補足】送信直前の変換処理。処理の流れ:
  // 1) ファイル読み込み中なら送信を拒否
  // 2) 入力欄の注釈（inputAnnotations）からファイル参照を集める
  //    - managedUpload（アップロード済み）: source とパスの妥当性（`..` などを含まない）を検証
  //    - managedFile（読み込み済みスナップショット）: 必須項目を検証
  // 3) どちらも無ければそのまま返す。あればサーバーに現在の scopeRevision を問い合わせ、
  //    すべての参照が同じリビジョンで取得されたか確認（ワークスペースが変わっていたらエラー）
  // 4) スナップショットは SHA-256 を再計算して検証し、テキスト添付ファイルとして追加
  //    （同名ファイルがあれば reference-N- 接頭辞で名前をずらす）
  // 5) プロンプト本文の末尾に「パス → 添付名」「アップロード済みパス一覧」の説明を追記して返す
  async function prepareInput(
    text: string,
    files: readonly PromptFile[] = [],
    metadata?: ComposerSubmitMetadata,
  ) {
    if ((pendingReads.current.get(source) ?? 0) > 0)
      throw new Error(
        'Wait for the selected file to finish loading before sending.',
      );
    const selected: Snapshot[] = [];
    const uploaded: ManagedUploadReference[] = [];
    for (const annotation of metadata?.inputAnnotations ?? []) {
      if (
        annotation.type !== 'reference' ||
        annotation.reference.kind !== 'file'
      )
        continue;
      const details = object(annotation.reference.metadata);
      const upload = object(details['managedUpload']);
      if (upload['version'] === 1) {
        if (
          upload['source'] !== source ||
          typeof upload['scopeRevision'] !== 'string' ||
          typeof upload['path'] !== 'string' ||
          upload['path'] !== details['filePath'] ||
          !upload['path'] ||
          upload['path']
            .split('/')
            .some((part) => !part || part === '.' || part === '..')
        )
          throw new Error('Workspace changed; select the file again.');
        if (!uploaded.some((item) => item.path === upload['path']))
          uploaded.push(upload as unknown as ManagedUploadReference);
        continue;
      }
      const item = object(details['managedFile']);
      if (
        item['version'] !== 1 ||
        item['source'] !== source ||
        typeof item['scopeRevision'] !== 'string' ||
        typeof item['path'] !== 'string' ||
        typeof item['name'] !== 'string' ||
        typeof item['text'] !== 'string' ||
        typeof item['sha256'] !== 'string'
      )
        throw new Error(
          'Workspace changed or file reference expired; select the file again.',
        );
      if (!selected.some((snapshot) => snapshot.path === item['path']))
        selected.push(item as unknown as Snapshot);
    }
    if (!selected.length && !uploaded.length)
      return { text, files: [...files] };
    if (!api || !workspaceId || !cwdRelative)
      throw new Error('Workspace file access is unavailable.');
    const scope = await api.query(
      {
        ...(sessionId === 'new' ? { workspaceId, cwdRelative } : { sessionId }),
        directory: '.',
        query: '',
      },
      { clientId },
    );
    if (
      !active.current ||
      currentSource.current !== source ||
      [...selected, ...uploaded].some(
        (item) => item.scopeRevision !== scope.scopeRevision,
      )
    )
      throw new Error('Workspace changed; select the file again.');
    const attached = [...files];
    const mapping: string[] = [];
    for (const snapshot of selected) {
      // Catch draft-storage corruption after the server validated the read.
      // サーバーが読み込みを検証した後に、下書きの保存領域で内容が壊れていないかを検出する。
      // 【補足】crypto.subtle.digest は Web Crypto API のハッシュ計算（非同期）。結果のバイト列を 16 進文字列にしている。
      const digest = Array.from(
        new Uint8Array(
          await crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(snapshot.text),
          ),
        ),
        (byte) => byte.toString(16).padStart(2, '0'),
      ).join('');
      if (digest !== snapshot.sha256)
        throw new Error('File snapshot is invalid; select the file again.');
      let name = snapshot.name;
      let index = 1;
      while (attached.some((file) => file.name === name))
        name = `reference-${index++}-${Array.from(snapshot.name).slice(-100).join('')}`;
      attached.push({ name, media_type: 'text/plain', text: snapshot.text });
      mapping.push(
        `${JSON.stringify(snapshot.path)} → ${JSON.stringify(name)}`,
      );
    }
    assertCurrent();
    const context = [
      ...(selected.length
        ? [
            `Workspace files (relative path → attachment):\n${mapping.join('\n')}`,
          ]
        : []),
      ...(uploaded.length
        ? [
            `Uploaded Workspace files (paths relative to the working directory):\n${uploaded.map((item) => JSON.stringify(item.path)).join('\n')}`,
          ]
        : []),
    ];
    return {
      text: `${text}\n\n${context.join('\n\n')}`,
      files: attached,
    };
  }
  return {
    actions: ready === source ? actions : undefined,
    uploadTarget,
    busy: busySource === source && (pendingReads.current.get(source) ?? 0) > 0,
    prepareInput,
    assertCurrent,
    error: failure?.source === source ? failure.message : undefined,
  };
}
