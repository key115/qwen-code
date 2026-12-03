import { describe, expect, it, vi } from 'vitest';
import {
  createFileProvider,
  createBuiltinProviderCache,
  createComposerTagForItem,
  createMcpResourcesProvider,
  escapeGlobQuery,
  fileReferenceInsertText,
  fileSearchGlobPattern,
  type AtMentionWorkspaceActions,
} from './useAtMentionSources';

// 【補足】このファイルの役割: hooks/useAtMentionSources.ts（Web Shell の入力欄で `@` を打ったときに出る
// 候補メニューのデータ源＝「プロバイダー」群と、その補助関数）の単体テスト。React は使わず、
// 関数を直接呼んで戻り値を検証する。主な検証対象:
// - createFileProvider: ファイル候補の取得と getCached() による Promise キャッシュの中断（abort）時の挙動
// - createMcpResourcesProvider: MCP サーバー候補が「参照挿入」か「リソース一覧へ潜る」かの切り替え
// - escapeGlobQuery / fileSearchGlobPattern / fileReferenceInsertText: 検索パターンと挿入文字列の生成
// 実際の呼び出し元は hooks/useAtMentionMenu.ts（メニュー本体のフック）。

// 【補足】テスト用ヘルパー: globWorkspace だけを持つ workspace actions でファイルプロバイダーを作る。
// listDirectory / searchWorkspaceFiles が無いので、クエリ付き検索は必ず glob 経路（キャッシュ globResults）を通る。
// 引数は順に actions 取得関数・現在ディレクトリ・キャッシュ・ラベル・説明・アップロード項目（なし）。

function globProvider(
  globWorkspace: AtMentionWorkspaceActions['globWorkspace'],
) {
  const cache = createBuiltinProviderCache();
  return createFileProvider(
    () => ({ globWorkspace }),
    () => '.',
    () => cache,
    'Files',
    '',
    () => null,
  );
}

describe('useAtMentionSources helpers', () => {
  // 【補足】中断された古い要求が、後から作られた「置き換え後のキャッシュ」を消さないことを検証する。
  // 1. 1 回目の検索（signal=first）は解決を保留した Promise を返すモック。first.abort() でキャッシュから外れる。
  // 2. 同じクエリの 2 回目（signal=second）は新しい glob 呼び出しを行い、新しい Promise がキャッシュに入る。
  // 3. その後 1 回目が AbortError で reject しても、getCached の `cache.get(key) === promise` 判定により
  //    2 回目のキャッシュは削除されない。
  // 4. 完了後に second を abort しても（完了時にリスナーを外すので）キャッシュは残り、3 回目はキャッシュから返る。
  // 結果として globWorkspace は 2 回しか呼ばれない。これが壊れると入力のたびに無駄な再検索が起きる。
  // Promise.withResolvers() は resolve/reject を外から呼べる Promise を作る（ES2024）。
  it('restarts an aborted glob lookup without losing its replacement cache', async () => {
    const firstRequest =
      Promise.withResolvers<
        Awaited<
          ReturnType<NonNullable<AtMentionWorkspaceActions['globWorkspace']>>
        >
      >();
    const globWorkspace = vi
      .fn<NonNullable<AtMentionWorkspaceActions['globWorkspace']>>()
      .mockImplementationOnce(() => firstRequest.promise)
      .mockResolvedValue({ matches: ['package.json'] });
    const provider = globProvider(globWorkspace);
    const first = new AbortController();
    const second = new AbortController();
    const stale = provider.search({ query: 'pack', signal: first.signal });
    first.abort();
    const current = provider.search({ query: 'pack', signal: second.signal });
    const settled = Promise.allSettled([stale, current]);

    firstRequest.reject(new DOMException('Aborted', 'AbortError'));
    expect(await settled).toMatchObject([
      { status: 'rejected', reason: { name: 'AbortError' } },
      { status: 'fulfilled', value: [{ label: 'package.json' }] },
    ]);
    second.abort();
    expect(
      await provider.search({
        query: 'pack',
        signal: new AbortController().signal,
      }),
    ).toMatchObject([{ label: 'package.json' }]);
    expect(globWorkspace).toHaveBeenCalledTimes(2);
  });

  // 【補足】完了済みの検索結果は、その後に元の signal が abort されてもキャッシュに残ることを検証する
  // （abort で捨てるのは「未完了」の Promise だけ）。2 回目はキャッシュから返り、glob は 1 回だけ呼ばれる。
  it('keeps completed glob results cached after their query is aborted', async () => {
    const globWorkspace = vi
      .fn()
      .mockResolvedValue({ matches: ['package.json'] });
    const provider = globProvider(globWorkspace);
    const first = new AbortController();
    expect(
      await provider.search({ query: 'pack', signal: first.signal }),
    ).toMatchObject([{ label: 'package.json' }]);
    first.abort();
    expect(
      await provider.search({
        query: 'pack',
        signal: new AbortController().signal,
      }),
    ).toMatchObject([{ label: 'package.json' }]);
    expect(globWorkspace).toHaveBeenCalledTimes(1);
  });
  // 【補足】MCP サーバー候補の出し分けを検証する。
  // - loadMcpResources（リソース読み込み操作）が無いときは、サーバー自体を `@mcp:<名前> ` として挿入できる
  //   'insert' 項目になる（名前中の空白は `\ ` にエスケープ）。説明はサーバーの description。
  // - loadMcpResources があるときは、そのサーバーのリソース一覧へ潜る 'mcp-server' 項目になり、
  //   説明はリソース件数（formatResourceCount の結果）になる。
  // readResources フラグで同じプロバイダーの actions を途中から切り替えている。MCP 状態はキャッシュ済みなので
  // 2 回目も loadMcpStatus の結果を再利用し、検索時点ではリソース本体（resources）を読まないことも確認する。
  it('keeps MCP servers referenceable without a resource-reading action', async () => {
    const loadMcpStatus = vi.fn().mockResolvedValue({
      servers: [
        {
          kind: 'mcp_server',
          name: 'docs team',
          disabled: false,
          resourceCount: 2,
          description: 'Catalog snapshot: partial tools, stale resources',
        },
      ],
    });
    const cache = createBuiltinProviderCache();
    const resources = vi.fn();
    let readResources = false;
    const provider = createMcpResourcesProvider(
      () => ({
        loadMcpStatus,
        ...(readResources ? { loadMcpResources: resources } : {}),
      }),
      () => cache,
      'MCP',
      '',
      (count) => `${count} resources`,
    );
    const request = { query: '', signal: new AbortController().signal };
    expect(await provider.search(request)).toMatchObject([
      {
        kind: 'insert',
        insertText: '@mcp:docs\\ team ',
        description: 'Catalog snapshot: partial tools, stale resources',
      },
    ]);
    readResources = true;
    expect(await provider.search(request)).toMatchObject([
      {
        kind: 'mcp-server',
        serverName: 'docs team',
        description: '2 resources',
      },
    ]);
    expect(resources).not.toHaveBeenCalled();
  });

  // 【補足】glob の特殊文字（* ? など）をエスケープし、英字を [aA] のような文字クラスに変えて
  // 大文字小文字を区別しない検索にする。glob 側に case-insensitive オプションが無くても動くようにするため。
  it('escapes glob metacharacters and folds letters into case-insensitive classes', () => {
    expect(escapeGlobQuery('a*b?')).toBe('[aA]\\*[bB]\\?');
    expect(escapeGlobQuery('')).toBe('');
  });

  // 【補足】ファイル検索用の glob パターン生成。空クエリは全ファイル（**/*）、それ以外は先頭の ./ を除き
  // 「どの階層でも名前の一部に一致」するパターンにする。
  it('builds a **/*<escaped>* pattern and strips a leading ./', () => {
    expect(fileSearchGlobPattern('')).toBe('**/*');
    expect(fileSearchGlobPattern('./src/foo')).toBe(
      '**/*[sS][rR][cC]/[fF][oO][oO]*',
    );
  });

  // 【補足】ファイル参照の挿入文字列は `@` + パス（空白は `\ ` にエスケープ）+ 末尾スペース。
  // 末尾スペースがあるので、挿入後そのまま続けて入力でき、参照の終わりも判別できる。
  it('produces an @-prefixed, trailing-space file reference insert', () => {
    expect(fileReferenceInsertText('a/b c.txt')).toBe('@a/b\\ c.txt ');
  });
  // 【補足】Managed（管理対象）環境向けの filesOnly モードを検証する。
  // - 空クエリのディレクトリ一覧では「現在ディレクトリ」項目を出さず、ファイル 1 件だけになる。
  // - 表示用ラベルは連続空白などを整形（sanitize）しうるが、選択時に作るタグ（createComposerTagForItem）の
  //   metadata.filePath には元のパス 'a  b.ts' がそのまま残る（実ファイルを正しく指すため）。
  // - クエリ付き検索は glob ではなく searchWorkspaceFiles に元の文字列と signal を渡し、targetPath も元のパスを保つ。
  // 最後の引数 true は browseDirectories（`/` で終わるクエリをディレクトリ閲覧として扱う）。
  it('keeps Managed file-only actions scoped and preserves unsanitized paths in selection metadata', async () => {
    const actions = {
      filesOnly: true,
      listDirectory: vi.fn(async () => ({
        kind: 'list' as const,
        path: '.',
        entries: [{ name: 'a  b.ts', kind: 'file' as const, ignored: false }],
        truncated: false,
      })),
      searchWorkspaceFiles: vi.fn(async () => ['nested/a  b.ts']),
    };
    const cache = createBuiltinProviderCache();
    const provider = createFileProvider(
      () => actions,
      () => '.',
      () => cache,
      'files',
      'files',
      () => null,
      true,
    );
    const signal = new AbortController().signal;
    const listing = await provider.search({ query: '', signal });
    expect(listing).toHaveLength(1);
    expect(
      createComposerTagForItem('files', listing[0]!, listing[0]!.insertText!),
    ).toMatchObject({ metadata: { filePath: 'a  b.ts', fileKind: 'file' } });
    const results = await provider.search({ query: 'a  b', signal });
    expect(actions.searchWorkspaceFiles).toHaveBeenCalledWith('a  b', signal);
    expect(results[0]).toMatchObject({ targetPath: 'nested/a  b.ts' });
  });
});
