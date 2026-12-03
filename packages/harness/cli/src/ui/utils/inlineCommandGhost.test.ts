/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: inlineCommandGhost.ts のテスト。入力欄で文の途中に "/コマンド名" を打ち始めたとき、
// カーソルの後ろに残りの文字を薄く表示する「ゴースト補完（ghost text）」の判定ロジックを検証する
// （hooks/useInlineCommandGhost.ts から使われる）。
// - findMidInputSlashQuery: 入力の中から、補完対象となる "/xxx" の xxx 部分を取り出す（対象外なら null）。
// - findBestCommandGhostMatch: コマンド一覧から最適な候補を選び、表示する残りの文字（suffix）を返す。
//   isUniqueMatch が true なら、確定時にコマンドの後ろに空白も付けてよい（候補が一意に決まっている）。
import { describe, it, expect } from 'vitest';
import {
  findBestCommandGhostMatch,
  findMidInputSlashQuery,
} from './inlineCommandGhost.js';
import { CommandKind, type SlashCommand } from '../commands/types.js';

// 【補足】テスト用のスラッシュコマンド定義を作るヘルパー。name だけ必須で、説明と種類（組み込み）は既定値を入れる。
// `Partial<SlashCommand> & { name: string }` は「全項目省略可能、ただし name は必須」という型。
function cmd(overrides: Partial<SlashCommand> & { name: string }): SlashCommand {
  return {
    description: `the ${overrides.name} command`,
    kind: CommandKind.BUILT_IN,
    ...overrides,
  } as SlashCommand;
}

// 【補足】文中の "/" がコマンドの始まりかを判定する。区切りとみなすのは空白・行頭（2 行目以降）・
// 全角の句読点や括弧（中国語・日本語の文で空白を入れずに続けるため）。
// "src/utils" のようなパスや URL（http://）、英語の半角句読点の直後では補完しない。
describe('findMidInputSlashQuery', () => {
  it('matches a slash token that follows a space', () => {
    expect(findMidInputSlashQuery('hello /extra')).toBe('extra');
  });

  // 【補足】入力の先頭の "/" は通常のスラッシュコマンドとして別の補完（ドロップダウン）が扱うので、ここでは対象外。
  it('does not match a slash at the very start of the input', () => {
    expect(findMidInputSlashQuery('/extra')).toBeNull();
  });

  it('matches a slash at the start of a continuation line', () => {
    // The caller prefixes a synthetic newline for rows > 0.
    // 先頭以外の行（行番号 > 0）には、呼び出し側が改行を補って先頭に付ける。
    expect(findMidInputSlashQuery('\n/extra')).toBe('extra');
    expect(findMidInputSlashQuery('\nhello /extra')).toBe('extra');
  });

  // 【補足】中国語の句点「。」や読点「、」、全角の「？」「！」の直後の "/" は補完対象。
  it('matches after CJK sentence punctuation', () => {
    expect(findMidInputSlashQuery('你好。/extra')).toBe('extra');
    expect(findMidInputSlashQuery('好的、/extra')).toBe('extra');
    expect(findMidInputSlashQuery('是吗？/extra')).toBe('extra');
    expect(findMidInputSlashQuery('快跑！/extra')).toBe('extra');
  });

  // 【補足】全角のカンマ・セミコロン・コロン・括弧の直後も補完対象。
  it('matches after the CJK punctuation that appears mid-sentence', () => {
    expect(findMidInputSlashQuery('参考模板，/extra')).toBe('extra');
    expect(findMidInputSlashQuery('参考模板；/extra')).toBe('extra');
    expect(findMidInputSlashQuery('参考模板：/extra')).toBe('extra');
    expect(findMidInputSlashQuery('见（/extra')).toBe('extra');
    expect(findMidInputSlashQuery('（见）/extra')).toBe('extra');
  });

  it('does not match after an English curly quote', () => {
    // macOS and Word turn a plain `"` into `“` in English prose, so treating it
    // as a separator would start a command lookup on an ordinary path.
    // macOS と Word は英文中で通常の二重引用符を開き引用符 “ に変換するため、これを区切り文字として扱うと通常のパスでコマンド検索を始めてしまう。
    expect(findMidInputSlashQuery('run “/usr')).toBeNull();
  });

  it('does not match after halfwidth punctuation', () => {
    // English writing puts a space there anyway, which \s already covers.
    // 英文ではいずれにせよその箇所に空白が入り、既に \s で扱える。
    expect(findMidInputSlashQuery('hello,/extra')).toBeNull();
    expect(findMidInputSlashQuery('http://extra')).toBeNull();
  });

  // 【補足】"50 / " のような割り算の記号など、"/" の後に何も入力されていなければ補完しない。
  it('does not match a bare slash with nothing typed after it', () => {
    expect(findMidInputSlashQuery('50 / ')).toBeNull();
    expect(findMidInputSlashQuery('50 /')).toBeNull();
  });

  it('does not match when the slash is not preceded by a separator', () => {
    expect(findMidInputSlashQuery('src/utils')).toBeNull();
    expect(findMidInputSlashQuery('a/b')).toBeNull();
    expect(findMidInputSlashQuery('模板/extra')).toBeNull();
  });

  // 【補足】"/extra" の後ろに空白や別の単語が続いている（カーソルがもうトークンの末尾にない）なら補完しない。
  it('does not match when the token is no longer at the cursor', () => {
    expect(findMidInputSlashQuery('hello /extra world')).toBeNull();
    expect(findMidInputSlashQuery('hello /extra ')).toBeNull();
  });

  // 【補足】コマンド名に使える文字（ハイフン、コロン、アンダースコア、ドット、数字）をすべて含む名前も取り出せる。
  it('accepts the full command-name character set', () => {
    expect(findMidInputSlashQuery('x /cc-plugins:one_shot.v2')).toBe(
      'cc-plugins:one_shot.v2',
    );
  });
});

// 【補足】候補選びの規則:
// 1. 非表示（hidden）のコマンドは除外し、大文字・小文字を区別せず前方一致で探す。
// 2. name > displayName > altNames（別名）の優先度で、最も高い段階の候補だけに絞る。
// 3. 候補が 1 つなら残りの全文字を、複数なら全候補に共通する接頭辞までを提示する。
// 4. 共通接頭辞がない場合は最も短い候補を提示する（ただし一意ではない扱い）。
// 5. 空白や "/" を含む候補は挿入するとトークンが壊れるため対象外。入力そのものと同じなら提示しない（null）。
describe('findBestCommandGhostMatch', () => {
  const commands = [
    cmd({ name: 'extract-approach' }),
    cmd({ name: 'exit' }),
    cmd({ name: 'export' }),
  ];

  // 【補足】"extra" に一致するのは extract-approach だけなので、未入力の "ct-approach" を提示し、一意とする。
  it('returns the not-yet-typed suffix of a unique prefix match', () => {
    expect(findBestCommandGhostMatch(commands, 'extra')).toEqual({
      token: 'extract-approach',
      isUniqueMatch: true,
      suffix: 'ct-approach',
    });
  });

  // 【補足】複数の候補が一致するときは、全候補に共通する部分までしか補完しない（どれか 1 つを勝手に選ばない）。
  it('offers only the prefix every match agrees on when several match', () => {
    const wcs = [
      cmd({ name: 'wcs-base' }),
      cmd({ name: 'wcs-engine' }),
      cmd({ name: 'wcs-engine-mock' }),
    ];

    // 29 same-prefix skills is the reported catalog: naming one of them would
    // be wrong far more often than right.
    // 報告されたカタログでは、同じ接頭辞を持つスキルが 29 件ある。
    // 一つを名指しすると、正しい候補に当たるより誤る場合の方がはるかに多い。
    expect(findBestCommandGhostMatch(wcs, 'wcs')).toEqual({
      token: 'wcs-',
      isUniqueMatch: false,
      suffix: '-',
    });

    // `wcs-engine` is a real command, but `wcs-engine-mock` still shares it, so
    // the match is not unique and accept must not append a trailing space.
    // wcs-engine は実在するコマンドだが wcs-engine-mock と接頭辞が共通なので、一意には定まらない。
    // 受け入れ時に末尾の空白を追加してはいけない。
    expect(findBestCommandGhostMatch(wcs, 'wcs-e')).toEqual({
      token: 'wcs-engine',
      isUniqueMatch: false,
      suffix: 'ngine',
    });
  });

  it('falls back to the shortest match when they share nothing', () => {
    // exit / export / extract-approach diverge immediately after "ex". Silence
    // would cost the ghost most short prefixes, so name the shortest — but
    // without the uniqueness flag, so accept leaves the trailing space off.
    // exit、export、extract-approach は「ex」の直後で分かれる。
    // 何も出さないと短い接頭辞の多くで候補を失うので、最も短いものを表示する。
    // ただし、一意であることを示すフラグは立てず、受け入れても末尾の空白は付けない。
    expect(findBestCommandGhostMatch(commands, 'ex')).toEqual({
      token: 'exit',
      isUniqueMatch: false,
      suffix: 'it',
    });
  });

  it('prefers a shared prefix over the fallback when one exists', () => {
    const pool = [cmd({ name: 'abcd' }), cmd({ name: 'abce' })];
    // The fallback would commit to `abcd`; the shared prefix stops at what both
    // agree on.
    // 代替動作なら abcd まで確定してしまう。
    // 共通接頭辞を使えば両方が一致する位置で止まる。
    expect(findBestCommandGhostMatch(pool, 'ab')).toEqual({
      token: 'abc',
      isUniqueMatch: false,
      suffix: 'c',
    });
  });

  // 【補足】最短候補が入力と同じ（"exit"）なら、補う文字がないので何も出さない。
  it('returns null when the shortest fallback is the query itself', () => {
    const pool = [cmd({ name: 'exit' }), cmd({ name: 'exit-now' })];
    expect(findBestCommandGhostMatch(pool, 'exit')).toBeNull();
  });

  // 【補足】"de" で "Deploy" に一致し、提示する文字は候補側の大文字・小文字のまま（"ploy"）。
  it('matches case-insensitively but preserves the candidate casing', () => {
    expect(findBestCommandGhostMatch([cmd({ name: 'Deploy' })], 'de')).toEqual({
      token: 'Deploy',
      isUniqueMatch: true,
      suffix: 'ploy',
    });
  });

  it('never builds a shared prefix out of candidates that disagree on casing', () => {
    // A case-insensitive prefix would emit `PLOY-` and read as "dePLOY-".
    // Neither candidate supplies that, so the fallback names one of them whole
    // and the inserted token stays a real command.
    // 大文字・小文字を無視して接頭辞を求めると PLOY- を出力して「dePLOY-」と見えるが、どの候補にもその表記はない。
    // このため代替動作では候補の一つを完全な形で示し、実在するコマンドが挿入されるようにする。
    const pool = [cmd({ name: 'DEPLOY-a' }), cmd({ name: 'deploy-b' })];
    expect(findBestCommandGhostMatch(pool, 'de')).toEqual({
      token: 'DEPLOY-a',
      isUniqueMatch: false,
      suffix: 'PLOY-a',
    });
  });

  it("treats one command's alternative spellings as a single match", () => {
    // `/tasks` carries altNames bg + background; letting them compete would
    // make an unambiguous command look ambiguous.
    // /tasks の altNames には bg と background がある。
    // これらまで別々の候補として競わせると、一意に決まるコマンドが曖昧に見えてしまう。
    const tasks = cmd({ name: 'tasks', altNames: ['bg', 'background'] });
    expect(findBestCommandGhostMatch([tasks], 'b')).toEqual({
      token: 'bg',
      isUniqueMatch: true,
      suffix: 'g',
    });
  });

  it('compares the shared prefix by code point, not code unit', () => {
    const shared = [cmd({ name: 'go😀x' }), cmd({ name: 'go😀y' })];
    expect(findBestCommandGhostMatch(shared, 'go')).toEqual({
      token: 'go😀',
      isUniqueMatch: false,
      suffix: '😀',
    });

    // Different emoji share only a high surrogate. A code-unit comparison would
    // hand back that half character as the shared prefix; a code-point one finds
    // nothing shared and drops to the fallback, which slices a whole candidate.
    // 異なる絵文字で上位サロゲートだけが同じ場合、コード単位の比較では文字の半分が共通接頭辞になる。
    // コードポイント単位なら共通部分はなく、代替処理で候補の文字を欠けなく切り出せる。
    const split = [cmd({ name: 'go😀x' }), cmd({ name: 'go😁y' })];
    expect(findBestCommandGhostMatch(split, 'go')).toEqual({
      token: 'go😀x',
      isUniqueMatch: false,
      suffix: '😀x',
    });
  });

  // 【補足】入力がすでに完全なコマンド名なら補完しない。一致なし・空入力・非表示コマンドも null。
  it('returns null when the query is already the complete name', () => {
    expect(findBestCommandGhostMatch(commands, 'exit')).toBeNull();
  });

  it('returns null when nothing matches', () => {
    expect(findBestCommandGhostMatch(commands, 'zzz')).toBeNull();
  });

  it('returns null for an empty query', () => {
    expect(findBestCommandGhostMatch(commands, '')).toBeNull();
  });

  it('skips hidden commands', () => {
    expect(
      findBestCommandGhostMatch([cmd({ name: 'secret', hidden: true })], 'se'),
    ).toBeNull();
  });

  // 【補足】説明が空でも表示対象のコマンドなら候補になる（説明の有無を表示可否と混同しない）。
  it('matches visible commands with an empty description', () => {
    expect(
      findBestCommandGhostMatch([cmd({ name: 'claim', description: '' })], 'cla'),
    ).toEqual({
      token: 'claim',
      isUniqueMatch: true,
      suffix: 'im',
    });
  });

  // 【補足】name で一致する候補があれば最優先、なければ displayName、それもなければ altNames の候補を選ぶ。
  it('ranks name above displayName above altName', () => {
    const pool = [
      cmd({ name: 'zzz-by-alt', altNames: ['ab-alt'] }),
      cmd({ name: 'zzz-by-display', displayName: 'ab-display' }),
      cmd({ name: 'ab-name' }),
    ];
    expect(findBestCommandGhostMatch(pool, 'ab')?.token).toBe('ab-name');

    const withoutName = pool.slice(0, 2);
    expect(findBestCommandGhostMatch(withoutName, 'ab')?.token).toBe(
      'ab-display',
    );

    expect(findBestCommandGhostMatch(pool.slice(0, 1), 'ab')?.token).toBe(
      'ab-alt',
    );
  });

  it('prunes to the best tier before computing the shared prefix', () => {
    // Mixing tiers would collapse to "ab-" and quietly undo the ranking above.
    // 優先度の異なる候補を混ぜると「ab-」まで縮み、上で決めた順位が失われる。
    const pool = [
      cmd({ name: 'ab-name' }),
      cmd({ name: 'zzz-by-display', displayName: 'ab-display' }),
    ];
    expect(findBestCommandGhostMatch(pool, 'ab')).toEqual({
      token: 'ab-name',
      isUniqueMatch: true,
      suffix: '-name',
    });
  });

  it('never completes to a candidate containing whitespace', () => {
    // MCP prompts carry a "server:prompt (MCP)" displayName; inserting it
    // would split the token in two. The canonical name still matches.
    // MCP プロンプトの displayName は「server:prompt (MCP)」の形で、挿入するとトークンが二つに分かれてしまう。
    // 正式名はそのまま一致する。
    const mcp = cmd({
      name: 'mcp__server__deploy',
      displayName: 'server:deploy (MCP)',
      kind: CommandKind.MCP_PROMPT,
    });
    expect(findBestCommandGhostMatch([mcp], 'server:de')).toBeNull();
    expect(findBestCommandGhostMatch([mcp], 'mcp__ser')?.token).toBe(
      'mcp__server__deploy',
    );
  });

  it('never completes to a candidate containing a slash', () => {
    // Loaders pass display names through unvalidated, and a candidate with a
    // `/` would be able to match a token the dropdown also owns.
    // ローダーは表示名を検証せずに渡す。
    // / を含む候補では、ドロップダウンも扱っているトークンに一致する可能性がある。
    const namespaced = cmd({ name: 'ops', displayName: 'team/ops' });
    expect(findBestCommandGhostMatch([namespaced], 'team')).toBeNull();
    expect(findBestCommandGhostMatch([namespaced], 'op')?.token).toBe('ops');
  });

  // 【補足】スキル（SKILL 種別のコマンド）も通常のコマンドと同じく補完対象になる。
  it('matches skills the same as any other command', () => {
    const skill = cmd({
      name: 'extract-approach',
      kind: CommandKind.SKILL,
    });
    expect(findBestCommandGhostMatch([skill], 'extra')?.suffix).toBe(
      'ct-approach',
    );
  });
});
