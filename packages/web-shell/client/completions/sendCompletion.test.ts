// 【補足】このファイルの役割: completions/sendCompletion.ts の createSendArgumentCompleter() の単体テスト。
// `/send` コマンド（別ワークスペース／別セッションへメッセージを送る）の入力欄で、
// オプション名（--workspace / --session-id）、ワークスペース名、セッション ID を補完できることを確認する。
// 実アプリでは App.tsx が補完関数を作り、slashCompletion.ts の getSlashCommandCompletionResult() に
// argumentCompleter として渡す。最後のテストではその連携（オフセット変換）も確認する。
import { describe, expect, it } from 'vitest';
import { createSendArgumentCompleter } from './sendCompletion';
import { getSlashCommandCompletionResult } from './slashCompletion';

// 【補足】テスト用の補完データ源（実際は App.tsx がサーバーから取得した一覧を渡す）。
// - workspaces: 3 つのワークスペース。'/work/my repo' は空白を含むので引用符付き補完の確認用。
// - currentWorkspaceCwd: 今開いているワークスペース（--workspace 省略時のセッション候補の取得元）。
// - resolveWorkspace: 入力されたワークスペース名/ID を cwd へ変換する。大文字小文字を無視し、
//   'backend' や 'backend-id' を '/work/backend' に解決する（それ以外は入力値をそのまま返す）。
// - sessionsFor: cwd ごとのセッション一覧。未知の cwd では undefined（＝一覧未取得）を返す。
// - optionDetail: オプション名の説明文（補完メニューの detail 欄に出る）。
const complete = createSendArgumentCompleter({
  workspaces: [
    { value: 'web', label: 'web', cwd: '/work/web' },
    { value: 'backend', label: 'Backend', cwd: '/work/backend' },
    { value: '/work/my repo', label: 'repo', cwd: '/work/my repo' },
  ],
  currentWorkspaceCwd: '/work/web',
  resolveWorkspace: (value) =>
    ['backend', 'backend-id'].includes(value.toLowerCase())
      ? '/work/backend'
      : value,
  sessionsFor: (cwd) =>
    cwd === '/work/backend'
      ? [
          { value: 'kid-1', label: 'Docs pass' },
          { value: 'kid-2', label: 'Fix build' },
        ]
      : cwd === '/work/web'
        ? [{ value: 'own-1', label: 'Here' }]
        : undefined,
  optionDetail: (option) => `about ${option}`,
});

// 【補足】補完結果から各候補の apply（選択時に行へ挿入される文字列）だけを取り出すヘルパー。
// 補完結果が null / undefined の場合は null を返す（`?.` と `??` による短絡評価）。
const applies = (line: string) =>
  complete(line)?.items.map((item) => item.apply) ?? null;

describe('send argument completion', () => {
  // 【補足】`/send ` 直後はオプション名を候補に出し、部分入力（--s）で絞り込めること。
  // オプションでない語（メッセージ本文）が始まったら補完を出さない（null）こと。
  // 戻り値の区別: undefined は「`/send` コマンドではない（通常のスラッシュ補完に任せる）」、
  // null は「`/send` だが補完メニューを出さない」。`/sendx` は別コマンドなので undefined、
  // 空白の無い `/send` はまだ引数入力前なので null になる。
  it('offers the options first, and nothing once the message starts', () => {
    expect(applies('/send ')).toEqual([
      '/send --workspace ',
      '/send --session-id ',
    ]);
    expect(applies('/send --s')).toEqual(['/send --session-id ']);
    expect(complete('/send check the build')).toBeNull();
    expect(complete('/send --workspace web fix it')).toBeNull();
    expect(complete('/sendx')).toBeUndefined();
    expect(complete('/send')).toBeNull();
  });

  // 【補足】--workspace の値としてワークスペース一覧を出し、空白を含むパスは "..." で囲んで挿入されること。
  // 引用符が無いと、後でコマンドを解析するときに空白で分割されて別の引数になってしまうため。
  it('offers workspaces, quoting a path with spaces', () => {
    expect(applies('/send --workspace ')).toEqual([
      '/send --workspace web ',
      '/send --workspace backend ',
      '/send --workspace "/work/my repo" ',
    ]);
    expect(applies('/send --workspace back')).toEqual([
      '/send --workspace backend ',
    ]);
  });

  // 【補足】--session-id の候補について:
  //   - 先に --workspace を指定していれば、そのワークスペースのセッション一覧を出す
  //     （'Backend' のような大文字や 'backend-id' のような ID 指定も resolveWorkspace で解決される）。
  //   - 部分入力 'fix' はラベル（'Fix build'）にも一致するので kid-2 だけが残る。
  //   - --workspace 省略時は現在のワークスペース（/work/web）のセッションを出す。
  //   - セッション ID 入力済み（末尾空白）は本文開始扱いで null。
  //   - セッション一覧が未取得（sessionsFor が undefined）なら null。
  it("offers the chosen workspace's sessions, or the current one's", () => {
    expect(applies('/send --workspace Backend --session-id ')).toEqual([
      '/send --workspace Backend --session-id kid-1 ',
      '/send --workspace Backend --session-id kid-2 ',
    ]);
    expect(applies('/send --workspace backend-id --session-id fix')).toEqual([
      '/send --workspace backend-id --session-id kid-2 ',
    ]);
    expect(applies('/send --workspace backend --session-id fix')).toEqual([
      '/send --workspace backend --session-id kid-2 ',
    ]);
    expect(applies('/send --session-id ')).toEqual([
      '/send --session-id own-1 ',
    ]);
    expect(
      complete('/send --workspace backend --session-id kid-1 '),
    ).toBeNull();
    expect(
      complete('/send --workspace "/work/my repo" --session-id '),
    ).toBeNull();
  });

  // 【補足】複数行の入力欄で 2 行目に `/send` を書いた場合でも、getSlashCommandCompletionResult() が
  // 補完関数の「行内オフセット」を「テキスト全体のオフセット」に正しく変換すること。
  // from が 'first line\n' の長さ（＝2 行目の先頭）になっていれば、置換範囲が 1 行目を壊さないと分かる。
  // getSlashCommandCompletionResult の引数は順に: テキスト, カーソル位置, コマンド一覧, スキル一覧,
  // 言語, 翻訳関数（キーをそのまま返すダミー）, カテゴリ順（既定）, 空クエリでも出すか, 引数補完関数。
  it('plugs into the slash menu at the right offsets', () => {
    const text = 'first line\n/send --workspace ba';
    const result = getSlashCommandCompletionResult(
      text,
      text.length,
      [],
      [],
      'en',
      (key) => key,
      undefined,
      false,
      complete,
    );
    expect(result).toMatchObject({
      from: 'first line\n'.length,
      to: text.length,
      items: [{ apply: '/send --workspace backend ' }],
    });
  });
});
