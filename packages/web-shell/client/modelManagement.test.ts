// 【補足】このファイルの役割: modelManagement.ts のテスト。
// Web Shell を埋め込むホスト（組み込み側アプリ）は、モデルの追加（/auth などのプロバイダー設定）や削除を
// UI 上で禁止できる（WebShellModelManagementOptions の allowAdd / allowDelete）。
// allowAdd=false のとき、ChatPane.tsx などは入力が「モデル設定用コマンド」かどうかを
// isModelSetupCommand() で判定してブロックする。ここではその判定が daemon（CLI 側のコマンド解決）と
// 同じ規則になっていること、コマンド一覧の読み込み前は安全側に倒すこと（fail closed）を検証する。
import { describe, expect, it } from 'vitest';
import {
  isModelCommandSnapshotReady,
  isModelSetupCommand,
  resolveModelManagement,
} from './modelManagement';

describe('model management policy', () => {
  // オプション省略時・空オブジェクト時はどちらも許可（true）になり、指定したキーだけが上書きされること。
  it('defaults omitted and empty options to allowing both actions', () => {
    expect(resolveModelManagement()).toEqual({
      allowAdd: true,
      allowDelete: true,
    });
    expect(resolveModelManagement({})).toEqual(resolveModelManagement());
    expect(resolveModelManagement({ allowAdd: false })).toEqual({
      allowAdd: false,
      allowDelete: true,
    });
    expect(resolveModelManagement({ allowDelete: false })).toEqual({
      allowAdd: true,
      allowDelete: false,
    });
  });
  // /auth とその別名（/login, /connect）、スラッシュの後に空白を挟んだ形も「設定コマンド」と判定されること。
  // 【補足】it.each は配列の各要素でテストを繰り返すパラメータ化テスト。%s に要素が埋め込まれる。
  it.each([
    '/auth',
    '/auth custom',
    '/auth\ncustom',
    // The daemon resolves these to /auth: its altNames, and whitespace it
    // tolerates between the slash and the token.
    // daemon はこれらも /auth として解決する: 別名（altNames）と、スラッシュとコマンド名の間の空白を許容するため。
    '/login',
    '/connect',
    '/ auth',
    '/\tauth',
  ])('recognizes setup command %s', (text) => {
    expect(isModelSetupCommand(text)).toBe(true);
  });
  // 似ているが別物の入力（/authenticate、/auth/path、文中の /auth、他コマンド）は設定コマンド扱いしないこと。
  it.each([
    '/authenticate',
    '/auth/path',
    'explain /auth',
    '/model',
    '/delete',
    // The daemon resolves names case-sensitively, so this reaches it as
    // prose; folding case would discard ordinary text under a policy toast.
    // daemon はコマンド名を大文字小文字を区別して解決するので、' /AUTH ' は普通の文章として daemon に届く。
    // ここで大文字小文字を無視すると、普通の入力文がポリシー通知（toast）付きで捨てられてしまう。
    ' /AUTH ',
  ])('preserves non-setup input %s', (text) => {
    expect(isModelSetupCommand(text)).toBe(false);
  });

  // daemon から届くコマンド一覧（スナップショット）にある組み込みの auth コマンドの形を模したデータ。
  // source: 'builtin-command' は「組み込みコマンド」を示す印。
  const builtinAuth = {
    name: 'auth',
    source: 'builtin-command',
    altNames: ['connect', 'login'],
  };

  // スナップショット上で組み込み auth に解決される入力は、別名・空白付きも含めてブロック対象になること。
  it.each(['/auth', '/login', '/connect', '/ auth'])(
    'blocks %s when the snapshot resolves it to the builtin auth command',
    (text) => {
      expect(isModelSetupCommand(text, [builtinAuth])).toBe(true);
    },
  );
  // プロジェクト/ユーザー定義の login / connect コマンドが組み込みの別名を上書き（shadow）している場合は、
  // そちらが実行されるので設定コマンドとして扱わない（実行可能のまま）。/auth 自体は引き続きブロック。
  it('keeps a host/project command shadowing a setup name runnable', () => {
    const commands = [
      builtinAuth,
      { name: 'login', source: 'project' },
      { name: 'connect', source: 'user' },
    ];
    expect(isModelSetupCommand('/login staging', commands)).toBe(false);
    expect(isModelSetupCommand('/connect', commands)).toBe(false);
    expect(isModelSetupCommand('/auth', commands)).toBe(true);
  });
  // プロジェクトコマンド auth が組み込み auth を置き換えているなら、/auth もブロックしない。
  it('keeps a project command named auth runnable when it replaces the builtin', () => {
    const commands = [
      { name: 'clear', source: 'builtin-command' },
      { name: 'auth', source: 'project' },
    ];
    expect(isModelSetupCommand('/auth acme', commands)).toBe(false);
  });
  it('fails closed when a ready snapshot carries no setup command at all', () => {
    // slashCommands.disabled: ['auth'] or an SSH policy whitelist produce a
    // builtin-marked snapshot without auth; with no project/user shadow the
    // bare names have no daemon command to resolve to, so refuse them.
    // 設定（slashCommands.disabled: ['auth']）や SSH 用の許可リストでは、組み込みマーク付きなのに auth を含まない
    // スナップショットになる。プロジェクト/ユーザー側の上書きも無い場合、これらの名前は daemon 側で解決先が
    // 存在しないので、拒否する（fail closed）。
    const commands = [{ name: 'clear', source: 'builtin-command' }];
    expect(isModelSetupCommand('/auth', commands)).toBe(true);
    expect(isModelSetupCommand('/login staging', commands)).toBe(true);
    expect(isModelSetupCommand('/connect', commands)).toBe(true);
    expect(isModelSetupCommand('/model', commands)).toBe(false);
    expect(isModelSetupCommand('/unknown', commands)).toBe(false);
  });
  // 組み込みエントリを 1 つも含まないスナップショット（空配列を含む）は「まだ読み込み中」とみなし、
  // 名前だけで判定して安全側（ブロック）に倒すこと。
  it('treats a snapshot without builtin entries as still loading', () => {
    expect(
      isModelSetupCommand('/auth', [{ name: 'auth', source: 'project' }]),
    ).toBe(true);
    expect(isModelSetupCommand('/auth', [])).toBe(true);
  });
});

// isModelCommandSnapshotReady(): source が 'builtin-command' の要素を 1 つでも含むときだけ
// 「読み込み完了」とみなすことを検証する。
it('recognizes only builtin-marked command snapshots as ready', () => {
  expect(isModelCommandSnapshotReady()).toBe(false);
  expect(isModelCommandSnapshotReady([])).toBe(false);
  expect(
    isModelCommandSnapshotReady([{ name: 'auth', source: 'project' }]),
  ).toBe(false);
  expect(
    isModelCommandSnapshotReady([
      { name: 'clear', source: 'builtin-command' },
      { name: 'auth', source: 'project' },
    ]),
  ).toBe(true);
});
