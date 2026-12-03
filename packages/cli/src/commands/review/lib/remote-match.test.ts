/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: remote-match.ts の単体テスト。remote-match.ts は `git remote -v` の出力から、
// レビュー対象 PR/CR のリポジトリ（owner/repo、ホスト、入れ子グループのパス）と一致するリモート名を探す。
// 本番では commands/review/match-remote.ts や fetch-pr.ts が使い、一致しなければ軽量モードに降格する。
// Aone（Alibaba 社内のコードレビュー基盤）関連のホスト判定 isAoneCanonicalHost / isAoneHostFamily は
// lib/platform/registry.ts・aone.ts・submit.ts などでプラットフォーム選択に使われる。
// 誤一致は「あるリポジトリをレビューして別のリポジトリへ投稿する」事故につながるため、一致判定の厳密さを重点的に検証する。

import { describe, it, expect } from 'vitest';
import {
  parseRemoteUrl,
  matchRemotes,
  normalizeSegment,
  hostsEquivalent,
  isAoneCanonicalHost,
  isAoneHostFamily,
} from './remote-match.js';

// 【補足】parseRemoteUrl はリモート URL（scp 形式 git@host:owner/repo、https、ssh://）を
// { host, owner, repo, groupPath }（すべて小文字化）に分解し、ホストのないもの（ローカルパス・file://）は null を返す。
// テーブル駆動テスト: cases 配列を it.each に渡し、'$name' でケース名をテスト名に展開する（JUnit の @ParameterizedTest に相当）。
describe('parseRemoteUrl', () => {
  interface ParseCase {
    name: string;
    url: string;
    want: {
      host: string;
      owner: string;
      repo: string;
      groupPath: string;
    } | null;
  }

  const cases: ParseCase[] = [
    {
      name: 'scp shape',
      url: 'git@github.com:QwenLM/qwen-code.git',
      want: {
        host: 'github.com',
        owner: 'qwenlm',
        repo: 'qwen-code',
        groupPath: 'qwenlm/qwen-code',
      },
    },
    {
      name: 'scp shape without .git',
      url: 'git@github.com:QwenLM/qwen-code',
      want: {
        host: 'github.com',
        owner: 'qwenlm',
        repo: 'qwen-code',
        groupPath: 'qwenlm/qwen-code',
      },
    },
    {
      name: 'https shape',
      url: 'https://github.com/wenshao/qwen-code.git',
      want: {
        host: 'github.com',
        owner: 'wenshao',
        repo: 'qwen-code',
        groupPath: 'wenshao/qwen-code',
      },
    },
    {
      name: 'https shape with trailing slash',
      url: 'https://github.com/wenshao/qwen-code/',
      want: {
        host: 'github.com',
        owner: 'wenshao',
        repo: 'qwen-code',
        groupPath: 'wenshao/qwen-code',
      },
    },
    {
      name: 'https shape with userinfo',
      url: 'https://user@github.com/wenshao/qwen-code.git',
      want: {
        host: 'github.com',
        owner: 'wenshao',
        repo: 'qwen-code',
        groupPath: 'wenshao/qwen-code',
      },
    },
    {
      name: 'ssh scheme with port',
      url: 'ssh://git@ghe.example.com:22/team/tool.git',
      want: {
        host: 'ghe.example.com',
        owner: 'team',
        repo: 'tool',
        groupPath: 'team/tool',
      },
    },
    {
      name: 'host case is normalised',
      url: 'git@GitHub.COM:Owner/Repo.git',
      want: {
        host: 'github.com',
        owner: 'owner',
        repo: 'repo',
        groupPath: 'owner/repo',
      },
    },
    {
      name: 'a nested-group path collapses to the last two segments',
      url: 'https://github.com/a/b/c.git',
      want: { host: 'github.com', owner: 'b', repo: 'c', groupPath: 'a/b/c' },
    },
    {
      name: 'an Aone nested-group clone collapses and is matchable',
      url: 'git@gitlab.alibaba-inc.com:group/subgroup/odps_src.git',
      want: {
        host: 'gitlab.alibaba-inc.com',
        owner: 'subgroup',
        repo: 'odps_src',
        groupPath: 'group/subgroup/odps_src',
      },
    },
    {
      name: 'bare local path',
      url: '/srv/git/qwen-code.git',
      want: null,
    },
    {
      name: 'file scheme has no host',
      url: 'file:///srv/git/qwen-code.git',
      want: null,
    },
    {
      name: 'colon without slash is not the scp shape',
      url: 'weird:thing',
      want: null,
    },
    {
      name: 'empty string',
      url: '',
      want: null,
    },
    {
      name: 'owner missing',
      url: 'https://github.com/qwen-code.git',
      want: null,
    },
  ];

  it.each(cases)('$name', ({ url, want }) => {
    expect(parseRemoteUrl(url)).toEqual(want);
  });
});

// 【補足】normalizeSegment はパス要素を比較用に正規化する（小文字化 → 末尾の .git を 1 つだけ除去）。
describe('normalizeSegment', () => {
  it('lowercases and strips one trailing .git', () => {
    expect(normalizeSegment('QwenLM')).toBe('qwenlm');
    expect(normalizeSegment('qwen-code.git')).toBe('qwen-code');
    // Uppercase .GIT pins the lowercase-THEN-strip order: strip-before-
    // lowercase would leave the suffix behind and fail every comparison.
    // 大文字の .GIT を使い、小文字化してから接尾辞を外す順序を検証する。
    // 先に接尾辞を外そうとすると大文字の部分が残り、比較に失敗する。
    expect(normalizeSegment('QWEN-CODE.GIT')).toBe('qwen-code');
    expect(normalizeSegment('qwen-code.git.git')).toBe('qwen-code.git');
  });
});

// 【補足】matchRemotes(remoteVOutput, want) は `git remote -v` の出力文字列と対象リポジトリから、一致したリモート名の配列 matched を返す。
// FORK_LAYOUT は「upstream を origin、自分のフォークを別名で登録した」典型的なフォーク構成の出力例（タブ区切り）。
describe('matchRemotes', () => {
  const FORK_LAYOUT = [
    'origin\tgit@github.com:QwenLM/qwen-code.git (fetch)',
    'origin\tgit@github.com:QwenLM/qwen-code.git (push)',
    'wenshao\tgit@github.com:wenshao/qwen-code.git (fetch)',
    'wenshao\tgit@github.com:wenshao/qwen-code.git (push)',
  ].join('\n');

  // 【補足】フォーク構成で upstream 側のリモート（origin）だけが一致することを確認。
  it('matches the upstream in a fork layout', () => {
    const { matched } = matchRemotes(FORK_LAYOUT, {
      owner: 'QwenLM',
      repo: 'qwen-code',
    });
    expect(matched).toEqual(['origin']);
  });

  // 【補足】フォーク側の owner を指定すればフォーク側のリモートだけが一致することを確認。
  it('matches the fork by its own owner', () => {
    const { matched } = matchRemotes(FORK_LAYOUT, {
      owner: 'wenshao',
      repo: 'qwen-code',
    });
    expect(matched).toEqual(['wenshao']);
  });

  // 【補足】owner/repo の大文字小文字を区別しないことを確認。
  it('compares case-insensitively', () => {
    const { matched } = matchRemotes(FORK_LAYOUT, {
      owner: 'QWENLM',
      repo: 'QWEN-CODE',
    });
    expect(matched).toEqual(['origin']);
  });

  // 【補足】指定側の repo に .git が付いていても一致することを確認。
  it('tolerates a .git suffix on the input repo', () => {
    const { matched } = matchRemotes(FORK_LAYOUT, {
      owner: 'QwenLM',
      repo: 'qwen-code.git',
    });
    expect(matched).toEqual(['origin']);
  });

  // The regression row: a substring comparison matched `shao/qwen-code`
  // against the `wenshao` remote and one review read one repository while
  // posting to another. Exact segment equality must not.
  // 以前は部分一致で shao/qwen-code が wenshao のリモートと一致し、レビューしたリポジトリと投稿先が食い違った。
  // パス要素単位の完全一致でこの退行を防ぐ。
  it('does not substring-match an owner contained in another', () => {
    const { matched } = matchRemotes(FORK_LAYOUT, {
      owner: 'shao',
      repo: 'qwen-code',
    });
    expect(matched).toEqual([]);
  });

  it('strips an explicit port from the input host before comparing', () => {
    // parse-args' PR_URL_RE keeps `host:port` in the verdict and lib/gh.ts'
    // HOSTNAME_RE accepts it, but a parsed remote URL never carries a port —
    // without the strip, a port-bearing GHE review could never match its own
    // remote and would be demoted to lightweight mode.
    // parse-args の PR_URL_RE は host:port を結果に含め、lib/gh.ts の HOSTNAME_RE もそれを認める。
    // 一方、リモート URL の解析結果にはポートがないので、比較前に取り除かないとポート付きの GHE レビューは自分のリモートを認識できず軽量モードになる。
    const remotes = [
      'origin\thttps://ghe.example.com/team/repo.git (fetch)',
      'origin\thttps://ghe.example.com/team/repo.git (push)',
    ].join('\n');
    expect(
      matchRemotes(remotes, {
        owner: 'team',
        repo: 'repo',
        host: 'ghe.example.com:8443',
      }).matched,
    ).toEqual(['origin']);
  });

  // 【補足】host を指定した場合、別ホストのリモートとは一致しないことを確認（host 省略時は github.com 扱い）。
  it('does not match a different host', () => {
    const { matched } = matchRemotes(FORK_LAYOUT, {
      owner: 'QwenLM',
      repo: 'qwen-code',
      host: 'ghe.example.com',
    });
    expect(matched).toEqual([]);
  });

  // 【補足】同じ owner/repo が github.com と GHE（GitHub Enterprise）の両方にある場合、指定ホストのリモートだけが一致することを確認。
  it('matches a GHE remote only under its own host', () => {
    const remotes = [
      'origin\tgit@github.com:QwenLM/qwen-code.git (fetch)',
      'origin\tgit@github.com:QwenLM/qwen-code.git (push)',
      'ghe\tgit@ghe.example.com:QwenLM/qwen-code.git (fetch)',
      'ghe\tgit@ghe.example.com:QwenLM/qwen-code.git (push)',
    ].join('\n');
    expect(
      matchRemotes(remotes, {
        owner: 'QwenLM',
        repo: 'qwen-code',
        host: 'ghe.example.com',
      }).matched,
    ).toEqual(['ghe']);
    expect(
      matchRemotes(remotes, { owner: 'QwenLM', repo: 'qwen-code' }).matched,
    ).toEqual(['origin']);
  });

  // 【補足】同じリポジトリを指すリモートが複数あれば、すべてを出力順に返すことを確認。
  it('reports every match when several remotes serve the same repo', () => {
    const remotes = [
      'upstream\thttps://github.com/QwenLM/qwen-code.git (fetch)',
      'upstream\thttps://github.com/QwenLM/qwen-code.git (push)',
      'mirror\tgit@github.com:QwenLM/qwen-code.git (fetch)',
      'mirror\tgit@github.com:QwenLM/qwen-code.git (push)',
    ].join('\n');
    const { matched } = matchRemotes(remotes, {
      owner: 'QwenLM',
      repo: 'qwen-code',
    });
    expect(matched).toEqual(['upstream', 'mirror']);
  });

  it('matches on the fetch URL only, and counts each remote once', () => {
    // pushurl differs from the fetch URL; only the fetch side serves
    // `git fetch <remote> pull/<n>/head`, so only it can match — and the
    // push line must not add a duplicate.
    // pushurl とフェッチ用 URL が異なる場合。
    // git fetch <remote> pull/<n>/head に使うのはフェッチ側なので、その行だけを照合し、プッシュ側の行で重複を加えない。
    const remotes = [
      'origin\thttps://github.com/QwenLM/qwen-code.git (fetch)',
      'origin\thttps://github.com/someone-else/push-target.git (push)',
    ].join('\n');
    const { matched } = matchRemotes(remotes, {
      owner: 'QwenLM',
      repo: 'qwen-code',
    });
    expect(matched).toEqual(['origin']);
  });

  // 【補足】push 用 URL だけが対象を指していても、fetch に使えないので一致としないことを確認。
  it('does not match when only the push URL points at the repo', () => {
    const remotes = [
      'origin\thttps://github.com/someone-else/fetch-side.git (fetch)',
      'origin\thttps://github.com/QwenLM/qwen-code.git (push)',
    ].join('\n');
    const { matched } = matchRemotes(remotes, {
      owner: 'QwenLM',
      repo: 'qwen-code',
    });
    expect(matched).toEqual([]);
  });

  it('matches a partial-clone remote despite the filter annotation', () => {
    // `git clone --filter=blob:none` makes `git remote -v` print
    // `<name>\t<url> (fetch) [blob:none]` — the annotation sits after the
    // marker and must not lose the remote (a silent exit-6 demotion for
    // every partial clone).
    // git clone --filter=blob:none で作ったクローンの git remote -v は、(fetch) の後に [blob:none] を表示する。
    // この注記のためにリモートを見落として、すべての部分クローンが終了値 6 で黙って軽量モードに移行することを防ぐ。
    const remotes = [
      'origin\thttps://github.com/QwenLM/qwen-code.git (fetch) [blob:none]',
      'origin\thttps://github.com/QwenLM/qwen-code.git (push)',
    ].join('\n');
    const { matched } = matchRemotes(remotes, {
      owner: 'QwenLM',
      repo: 'qwen-code',
    });
    expect(matched).toEqual(['origin']);
  });

  // 【補足】解析できないリモート（ローカルパス）は無視し、他のリモートの照合を続けることを確認。
  it('skips unparsable remotes', () => {
    const remotes = [
      'local\t/srv/git/qwen-code.git (fetch)',
      'local\t/srv/git/qwen-code.git (push)',
      'origin\tgit@github.com:QwenLM/qwen-code.git (fetch)',
      'origin\tgit@github.com:QwenLM/qwen-code.git (push)',
    ].join('\n');
    const { matched } = matchRemotes(remotes, {
      owner: 'QwenLM',
      repo: 'qwen-code',
    });
    expect(matched).toEqual(['origin']);
  });

  // 【補足】リモートが 1 つもなければ空配列になることを確認。
  it('handles empty output', () => {
    const { matched } = matchRemotes('', {
      owner: 'QwenLM',
      repo: 'qwen-code',
    });
    expect(matched).toEqual([]);
  });

  it('matches an Aone CR-URL web host against a git-host remote', () => {
    // A CR URL uses code.alibaba-inc.com (web); the clone's remote uses
    // gitlab.alibaba-inc.com (git). They are the same platform.
    // CR の URL は Web 用の code.alibaba-inc.com、クローンのリモートは Git 用の gitlab.alibaba-inc.com を使う。
    // 同じプラットフォームである。
    const { matched } = matchRemotes(
      'origin\tgit@gitlab.alibaba-inc.com:maxcompute/odps_src.git (fetch)\n',
      { owner: 'maxcompute', repo: 'odps_src', host: 'code.alibaba-inc.com' },
    );
    expect(matched).toEqual(['origin']);
  });

  it("a nested-group target does NOT match a different group's same-named repo", () => {
    // The owner/repo collapse is non-injective: groupA/frontend/app and
    // groupB/frontend/app share their last two segments. With the full
    // group path carried, the match compares every segment and refuses the
    // wrong group — the review-one-repo-post-to-another hazard.
    // groupA/frontend/app と groupB/frontend/app は末尾 2 要素が同じなので owner/repo に縮めると区別できない。
    // グループの完全なパスがある場合は全要素を比較し、別のグループのリポジトリをレビューまたは投稿の対象にしない。
    const remoteV =
      'origin\tgit@gitlab.alibaba-inc.com:groupB/frontend/app.git (fetch)\n';
    const { matched } = matchRemotes(remoteV, {
      owner: 'frontend',
      repo: 'app',
      host: 'code.alibaba-inc.com',
      groupPath: 'groupA/frontend/app',
    });
    expect(matched).toEqual([]);
  });

  // 【補足】groupPath が完全に一致する入れ子グループのリモートは一致することを確認（上のテストの対照ケース）。
  it("a nested-group target matches its own group's remote", () => {
    const remoteV =
      'origin\tgit@gitlab.alibaba-inc.com:groupA/frontend/app.git (fetch)\n';
    const { matched } = matchRemotes(remoteV, {
      owner: 'frontend',
      repo: 'app',
      host: 'code.alibaba-inc.com',
      groupPath: 'groupA/frontend/app',
    });
    expect(matched).toEqual(['origin']);
  });

  it('without a group path the last-two rule stands (two-segment want)', () => {
    // GitHub targets and bare numbers carry no nested path — the collapse
    // comparison remains, so a nested-group remote still matches its last
    // two segments.
    // GitHub の指定や番号だけの指定には入れ子のパスがないため、従来どおり末尾 2 要素で比較し、入れ子のグループに属するリモートでも末尾が合えば一致とする。
    const remoteV =
      'origin\tgit@gitlab.alibaba-inc.com:groupB/frontend/app.git (fetch)\n';
    const { matched } = matchRemotes(remoteV, {
      owner: 'frontend',
      repo: 'app',
      host: 'code.alibaba-inc.com',
    });
    expect(matched).toEqual(['origin']);
  });

  it('a nested-group target does NOT match a two-segment remote', () => {
    // A two-segment remote can never BE the nested target's repo — the
    // fallback must not lend it the match (reverse direction of the
    // same-tail hazard).
    // 2 要素しかないリモートは、完全なパスが入れ子になっている対象と同じリポジトリではない。
    // 逆向きに比較したときも、末尾が同じために代替の判定で一致させてはならない。
    const remoteV =
      'origin\tgit@gitlab.alibaba-inc.com:frontend/app.git (fetch)\n';
    const { matched } = matchRemotes(remoteV, {
      owner: 'frontend',
      repo: 'app',
      host: 'code.alibaba-inc.com',
      groupPath: 'groupA/frontend/app',
    });
    expect(matched).toEqual([]);
  });

  it('a two-segment target path does NOT match a nested remote', () => {
    // The CR URL pins an exact two-segment repo; a nested remote sharing
    // its tail is a different project.
    // CR の URL が正確に 2 要素のリポジトリを指す場合、その末尾を共有する入れ子のリモートは別プロジェクトである。
    const remoteV =
      'origin\tgit@gitlab.alibaba-inc.com:groupB/frontend/app.git (fetch)\n';
    const { matched } = matchRemotes(remoteV, {
      owner: 'frontend',
      repo: 'app',
      host: 'code.alibaba-inc.com',
      groupPath: 'frontend/app',
    });
    expect(matched).toEqual([]);
  });
});

// 【補足】hostsEquivalent(a, b) は 2 つのホストが同じプラットフォームを指すか判定する。
// ポート・末尾のドット・大文字小文字の違いを正規化し、Aone の Web ホストと Git ホストを同一とみなす。
describe('hostsEquivalent', () => {
  it('identical hosts are equivalent', () => {
    expect(hostsEquivalent('github.com', 'github.com')).toBe(true);
  });

  it('Aone web and git hosts are one equivalence class', () => {
    expect(
      hostsEquivalent('code.alibaba-inc.com', 'gitlab.alibaba-inc.com'),
    ).toBe(true);
    expect(
      hostsEquivalent('gitlab.alibaba-inc.com', 'code.alibaba-inc.com'),
    ).toBe(true);
  });

  it('different non-Aone hosts are not equivalent', () => {
    expect(hostsEquivalent('github.com', 'gitlab.alibaba-inc.com')).toBe(false);
    expect(hostsEquivalent('a.com', 'b.com')).toBe(false);
  });

  it('equates the alias across spelling variants (port, dot, case)', () => {
    // The CR-URL grammar keeps `(?::\d+)?` inside the host capture, so a
    // review recorded from `code.alibaba-inc.com:443` must still bind a
    // submission carrying the skill-mandated `gitlab.alibaba-inc.com` —
    // raw spelling equality died at the gate after the whole review ran.
    // CR の URL を解析する構文はポートもホストとして取り出す。
    // code.alibaba-inc.com:443 で記録したレビューでも、スキルが指定する gitlab.alibaba-inc.com に対する投稿と対応付ける。
    // 表記の生の一致を求めると、全レビュー完了後の判定で失敗していた。
    expect(
      hostsEquivalent('code.alibaba-inc.com:443', 'gitlab.alibaba-inc.com'),
    ).toBe(true);
    expect(
      hostsEquivalent('CODE.ALIBABA-INC.COM', 'gitlab.alibaba-inc.com.'),
    ).toBe(true);
    // Same-host spellings with variants are identical too.
    // 同じホスト同士であっても、表記の揺れは同一として扱う。
    expect(hostsEquivalent('github.com:443', 'GITHUB.COM')).toBe(true);
  });
});

// 【補足】isAoneCanonicalHost は書き込み先（投稿先）の選択に使う厳密な判定で、Aone の正規 2 ホストだけを受け入れる。
describe('isAoneCanonicalHost', () => {
  it('accepts only the canonical Aone web/git pair', () => {
    expect(isAoneCanonicalHost('code.alibaba-inc.com')).toBe(true);
    expect(isAoneCanonicalHost('gitlab.alibaba-inc.com')).toBe(true);
  });

  it('normalizes port, trailing dot and case like the family predicate', () => {
    expect(isAoneCanonicalHost('CODE.ALIBABA-INC.COM')).toBe(true);
    expect(isAoneCanonicalHost('gitlab.alibaba-inc.com:443')).toBe(true);
    expect(isAoneCanonicalHost('code.alibaba-inc.com.')).toBe(true);
  });

  it('REJECTS the family wildcard — a GHE host is not Aone', () => {
    // The `.alibaba-inc.com` suffix also names GitHub Enterprise
    // instances; a write must not select a1 on a family resemblance.
    // .alibaba-inc.com で終わる GitHub Enterprise インスタンスもある。
    // ドメイン末尾が似ているだけで書き込みに a1 を選ばない。
    expect(isAoneCanonicalHost('ghe.alibaba-inc.com')).toBe(false);
    expect(isAoneCanonicalHost('github.alibaba-inc.com')).toBe(false);
  });

  it('rejects non-Aone and empty hosts', () => {
    expect(isAoneCanonicalHost('github.com')).toBe(false);
    expect(isAoneCanonicalHost(undefined)).toBe(false);
    expect(isAoneCanonicalHost('')).toBe(false);
  });
});

// 【補足】isAoneHostFamily は *.alibaba-inc.com 全体を Aone 系とみなす広い判定（検出用）。上の厳密判定との違いを対比して検証する。
describe('isAoneHostFamily', () => {
  it('accepts both canonical Aone hosts', () => {
    expect(isAoneHostFamily('gitlab.alibaba-inc.com')).toBe(true);
    expect(isAoneHostFamily('code.alibaba-inc.com')).toBe(true);
  });

  it('normalizes the spelling variants through the shared helper', () => {
    // Same three spellings `hostsEquivalent` and `isAoneCanonicalHost`
    // admit: case, a port kept inside the CR-URL host capture, and the
    // FQDN trailing dot.
    // hostsEquivalent と isAoneCanonicalHost が認めるものと同じ 3 つの表記違い。
    // 大文字小文字、CR の URL から抽出したホストに含まれるポート、FQDN 末尾のドットを扱う。
    expect(isAoneHostFamily('CODE.ALIBABA-INC.COM')).toBe(true);
    expect(isAoneHostFamily('code.alibaba-inc.com:443')).toBe(true);
    expect(isAoneHostFamily('code.alibaba-inc.com.')).toBe(true);
  });

  it('accepts the wider .alibaba-inc.com family', () => {
    // Family detection is deliberately wider than the write router: a GHE
    // instance must still be recognised as Aone here.
    // プラットフォーム系列の検出範囲は書き込み先の選択より意図して広く、この判定では GHE インスタンスも Aone 系として認識する。
    expect(isAoneHostFamily('ghe.alibaba-inc.com')).toBe(true);
  });

  it('rejects non-Aone and empty hosts', () => {
    expect(isAoneHostFamily('github.com')).toBe(false);
    expect(isAoneHostFamily(undefined)).toBe(false);
    expect(isAoneHostFamily('')).toBe(false);
  });
});
