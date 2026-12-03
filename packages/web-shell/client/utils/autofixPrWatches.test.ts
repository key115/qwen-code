/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonAutofixPrWatch } from '../daemon/workspace/types';
import {
  buildAutofixPrRestartCommand,
  buildAutofixPrStartCommand,
  findWatchForPr,
  getWatchActiveStatus,
  indexAutofixPrWatches,
  isPrOpenForAutofix,
  isValidAutofixPrWatchInterval,
  isWatchActivePhase,
  nonEmptyCwd,
  normalizePrUrlKey,
  parseAutofixPrInput,
  parseAutofixPrTick,
  resumeCommand,
  stopCommand,
  summarizeAutofixPrWatches,
  summarizeSessionPrWatchStatus,
  watchOfTask,
  watchPhase,
} from './autofixPrWatches';

// 【補足】このファイルの役割: utils/autofixPrWatches.ts の単体テスト。
// `/autofix-pr` は、GitHub の Pull Request を監視（watch）し、CI 失敗やレビュー指摘があれば
// エージェントが自動で修正して push する機能。監視はスケジュールタスク（定期実行）として登録され、
// 定期実行のプロンプトは `Run /autofix-pr tick <owner>/<repo>#<n> [--task <id>] ...` の形になる。
// このテストでは主に次を検証する:
//   - tick プロンプトの解析と、そのタスクに対応する watch の特定（古いタスク = stale の判定）
//   - watch の状態（phase: merged / closed / ended / fixing / watching / idle など）の優先順位
//   - 開始・再開・停止コマンド文字列の組み立て（UI のボタンが「ユーザーが打つのと同じ」コマンドを送る）
//   - PR URL の正規化と入力の解析（大文字小文字・サブページ・不正 URL の扱い）
//   - 複数クローン/ワークスペースにまたがる watch の集約と、要対応（needsHuman）件数の数え方
// UI 側（サイドバーのバッジや PR 監視ダイアログ）がこれらを使って表示を決める。

// 【補足】テスト用 watch（daemon が返す PR 監視レコード）のファクトリ。既定は「PR #12 を 2 分ごとに監視中」。
// Partial<...> で指定したフィールドだけを上書きできる。
const watch = (
  over: Partial<DaemonAutofixPrWatch> = {},
): DaemonAutofixPrWatch => ({
  pr: 12,
  repo: 'o/r',
  host: 'github.com',
  url: 'https://github.com/o/r/pull/12',
  headRefName: 'feat',
  headSha: 'a'.repeat(40),
  pushes: 0,
  maxPushes: 10,
  session: 's',
  preparedAt: null,
  lastCheck: null,
  checkedRecently: true,
  lastRound: null,
  stopped: null,
  watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
  ended: null,
  needsHuman: [],
  worktreeExists: true,
  fix: null,
  ...over,
});

describe('parseAutofixPrTick', () => {
  it('reads the prompt `schedule` writes, its options and instructions after', () => {
    expect(parseAutofixPrTick('Run /autofix-pr tick o/r#12')).toEqual({
      repo: 'o/r',
      pr: 12,
    });
    expect(
      parseAutofixPrTick(
        'Run /autofix-pr tick my-org/repo.js#7 --task feedc0ffee12 --no-reply -- keep the API',
      ),
    ).toEqual({ repo: 'my-org/repo.js', pr: 7, task: 'feedc0ffee12' });
    expect(
      parseAutofixPrTick(
        'Run /autofix-pr tick o/r#12 --task feedc0ffee12 --in-place --no-reply -- keep API',
      ),
    ).toEqual({ repo: 'o/r', pr: 12, task: 'feedc0ffee12' });
  });

  // 【補足】PR 番号 0・数字以外が続く・別サブコマンド・前置き文がある・repo 形式が不正、などは
  // tick プロンプトとみなさない（null）。誤認すると無関係なスケジュールタスクを PR 監視として表示してしまう。
  it('takes no other prompt for a watch', () => {
    for (const prompt of [
      'summarize the day',
      'Run /autofix-pr tick o/r#0',
      'Run /autofix-pr tick o/r#12x',
      'Run /autofix-pr status 12',
      'Please Run /autofix-pr tick o/r#12',
      'Run /autofix-pr tick o#12',
    ]) {
      expect(parseAutofixPrTick(prompt)).toBeNull();
    }
  });
});

describe('watchOfTask', () => {
  it("finds the task's watch, whatever the case of the repository", () => {
    const recorded = watch({ repo: 'O/R' });
    expect(
      watchOfTask('Run /autofix-pr tick o/r#12 --task feedc0ffee12', [
        watch({ pr: 13 }),
        recorded,
      ]),
    ).toEqual({ watch: recorded, stale: false });
    expect(watchOfTask('Run /autofix-pr tick o/r#14', [recorded])).toBeNull();
    expect(watchOfTask('Run /autofix-pr tick o/r#12', undefined)).toBeNull();
  });

  // 【補足】stale（古い）タスク = 次回実行時に自ら停止するタスク。daemon 側のゲートと同じ基準で判定する:
  // watch が終了済み、別のタスク ID が記録されている、ID 付きタスクなのに watch 側に記録がない、など。
  it('calls a task stale as its gate does: an ended watch, another task, or none where it has an id', () => {
    // 【補足】`?.stale` はオプショナルチェーン: 戻り値が null なら undefined になり例外にならない。
    const staleOf = (prompt: string, over: Partial<DaemonAutofixPrWatch>) =>
      watchOfTask(prompt, [watch(over)])?.stale;
    const withId = 'Run /autofix-pr tick o/r#12 --task feedc0ffee12';
    const noId = 'Run /autofix-pr tick o/r#12';
    expect(staleOf(withId, {})).toBe(false);
    expect(staleOf('Run /autofix-pr tick o/r#12 --task 000000000000', {})).toBe(
      true,
    );
    expect(staleOf(withId, { watch: null })).toBe(true);
    expect(
      staleOf(withId, { ended: { at: '2026-10-26T10:00:00Z', reason: 'x' } }),
    ).toBe(true);
    // A task from before task ids is not the one recorded once there is one.
    // （訳）タスク ID 導入前に作られた（ID なしの）タスクは、watch 側に ID が記録されている以上、そのタスクではない。
    expect(staleOf(noId, {})).toBe(true);
    // Nor stale where nothing says otherwise.
    // （訳）逆に、それを否定する情報が何もなければ stale ではない（watch 側にも ID がない、または watch がない場合）。
    expect(
      staleOf(noId, {
        watch: { every: 2, reply: true, instructions: '' },
      }),
    ).toBe(false);
    expect(staleOf(noId, { watch: null })).toBe(false);
  });
});

describe('watchPhase', () => {
  // 【補足】状態判定の優先順位: PR 自体の終了（merged/closed）> watch の終了（ended）>
  // スケジュール解除（unscheduled）> 修正中（fixing、古い修正は abandonedFix）> 監視中（watching）/ 待機（idle）。
  // checkedRecently は「最近チェックが走ったか」で、false なら idle 扱い。
  it('reads an ended PR first, then an ended watch, then the fix, then the checks', () => {
    const fix = { attempt: '0123456789ab', startedAt: null, fresh: true };
    expect(watchPhase(watch({ stopped: 'merged', fix }))).toBe('merged');
    expect(watchPhase(watch({ stopped: 'closed' }))).toBe('closed');
    expect(
      watchPhase(watch({ ended: { at: 'x', reason: 'stopped' }, fix })),
    ).toBe('ended');
    expect(watchPhase(watch({ watch: null, fix }))).toBe('unscheduled');
    expect(watchPhase(watch({ fix, checkedRecently: false }))).toBe('fixing');
    expect(watchPhase(watch({ fix: { ...fix, fresh: false } }))).toBe(
      'abandonedFix',
    );
    expect(watchPhase(watch())).toBe('watching');
    expect(watchPhase(watch({ checkedRecently: false }))).toBe('idle');
  });
});

it('stops and resumes a watch as a user types it', () => {
  expect(stopCommand(watch())).toBe('/autofix-pr stop 12');
  expect(resumeCommand(watch())).toBe('/autofix-pr resume 12');
});

describe('buildAutofixPrStartCommand', () => {
  // 【補足】UI のフォーム入力から `/autofix-pr` コマンド文字列を組み立てる。要点:
  //   - 既定値（間隔 every が無効値 3 など）のオプションは省略する。指示文の改行や前後空白は 1 行に整える。
  //   - mode 'once' は 1 回だけ実行、inPlaceWatch は worktree ではなく現在のチェックアウトで監視する。
  //   - buildAutofixPrRestartCommand は既存 watch の設定（間隔・返信なし・指示文）を引き継いで再開コマンドを作る。
  //   - isValidAutofixPrWatchInterval は UI で選べる間隔かどうか（5 は可、3 は不可）を判定する。
  it('builds watch, once, inPlaceWatch, interval, no-reply, and instructions commands', () => {
    expect(
      buildAutofixPrStartCommand({ pr: 'https://github.com/o/r/pull/12' }),
    ).toBe('/autofix-pr https://github.com/o/r/pull/12');
    expect(
      buildAutofixPrStartCommand({
        pr: 12,
        mode: 'watch',
        every: 5,
        noReply: true,
        instructions: '  keep the public API\nunchanged  ',
      }),
    ).toBe('/autofix-pr 12 --every 5 --no-reply keep the public API unchanged');
    expect(
      buildAutofixPrStartCommand({
        pr: 12,
        mode: 'watch',
        every: 3,
      }),
    ).toBe('/autofix-pr 12');
    expect(isValidAutofixPrWatchInterval(5)).toBe(true);
    expect(isValidAutofixPrWatchInterval(3)).toBe(false);
    expect(
      buildAutofixPrStartCommand({
        pr: 'https://github.com/o/r/pull/12',
        mode: 'once',
        every: 5,
        noReply: true,
      }),
    ).toBe('/autofix-pr https://github.com/o/r/pull/12 --once --no-reply');
    expect(
      buildAutofixPrStartCommand({
        pr: 'https://github.com/o/r/pull/12',
        inPlaceWatch: true,
        every: 5,
      }),
    ).toBe(
      '/autofix-pr https://github.com/o/r/pull/12 --in-place --watch --every 5',
    );
    expect(
      buildAutofixPrStartCommand({
        pr: 'https://github.com/o/r/pull/12',
        inPlaceWatch: true,
        every: 3,
      }),
    ).toBe('/autofix-pr https://github.com/o/r/pull/12 --in-place --watch');
    expect(buildAutofixPrRestartCommand(watch({ inPlace: true }))).toBe(
      '/autofix-pr https://github.com/o/r/pull/12 --in-place --watch',
    );
    expect(buildAutofixPrRestartCommand(watch({ inPlace: false }))).toBe(
      '/autofix-pr https://github.com/o/r/pull/12',
    );
    // R2-18 + F1: preserve non-default every, --no-reply, and instructions on restart
    // for both worktree and in-place watches.
    // （訳）R2-18 + F1（レビュー指摘番号）: 再開時に、既定以外の every、--no-reply、指示文を
    // worktree 監視・in-place 監視の両方で保持する。
    expect(
      buildAutofixPrRestartCommand(
        watch({
          inPlace: false,
          watch: {
            every: 30,
            reply: false,
            instructions: 'keep public API stable',
            task: 'feedc0ffee12',
          },
        }),
      ),
    ).toBe(
      '/autofix-pr https://github.com/o/r/pull/12 --every 30 --no-reply keep public API stable',
    );
    expect(
      buildAutofixPrRestartCommand(
        watch({
          inPlace: true,
          watch: {
            every: 30,
            reply: false,
            instructions: 'keep public API stable',
            task: 'feedc0ffee12',
          },
        }),
      ),
    ).toBe(
      '/autofix-pr https://github.com/o/r/pull/12 --in-place --watch --every 30 --no-reply keep public API stable',
    );
    expect(nonEmptyCwd('  ')).toBeUndefined();
    expect(nonEmptyCwd('/w/a')).toBe('/w/a');
  });
});

describe('normalizePrUrlKey and parseAutofixPrInput', () => {
  // 【補足】PR URL を `host/owner/repo#番号`（小文字）の比較用キーに正規化する。/files や /checks、
  // .diff などのサブページも同じ PR とみなす。javascript: スキーム、issue の URL、番号 0 などは null。
  // 同じ PR を別表記の URL で開いても同一の watch として扱うために必要。
  it('canonicalizes PR URLs case-insensitively and strips PR sub-page paths', () => {
    expect(normalizePrUrlKey('https://GitHub.com/Acme/Widgets/pull/12/')).toBe(
      'github.com/acme/widgets#12',
    );
    expect(
      normalizePrUrlKey('https://github.com/Acme/Widgets/pull/12/files'),
    ).toBe('github.com/acme/widgets#12');
    expect(
      normalizePrUrlKey('https://github.com/Acme/Widgets/pull/12/checks?x=1'),
    ).toBe('github.com/acme/widgets#12');
    expect(
      normalizePrUrlKey('https://github.com/Acme/Widgets/pull/12.diff'),
    ).toBe('github.com/acme/widgets#12');
    expect(
      normalizePrUrlKey('https://git.corp.example:8443/Org/Repo/pull/7'),
    ).toBe('git.corp.example:8443/org/repo#7');
    expect(normalizePrUrlKey('javascript:alert(1)')).toBeNull();
    expect(normalizePrUrlKey('https://github.com/o/r/issues/12')).toBeNull();
    expect(normalizePrUrlKey('https://github.com/o/r/pull/0')).toBeNull();
    expect(normalizePrUrlKey('https://github.com/o/r/pull/12x')).toBeNull();
  });

  // 【補足】フォームの PR 入力欄を解析する。`42` / `#42` は番号、http(s) の PR URL は正規化した URL + 番号。
  // owner に `%20--yes` のような文字を含む URL は拒否する。コマンド文字列に埋め込まれるため、
  // オプション注入（`--yes` が別オプションとして解釈される）を防ぐ意味がある【推測】。
  it('parses bare numbers, #numbers, and http(s) PR URLs including sub-paths', () => {
    expect(parseAutofixPrInput('42')).toEqual({ kind: 'number', number: 42 });
    expect(parseAutofixPrInput('#42')).toEqual({ kind: 'number', number: 42 });
    expect(
      parseAutofixPrInput('https://github.com/Acme/Widgets/pull/42/'),
    ).toEqual({
      kind: 'url',
      url: 'https://github.com/Acme/Widgets/pull/42',
      number: 42,
    });
    expect(
      parseAutofixPrInput(
        'https://github.com/Acme/Widgets/pull/42/files#diff-123',
      ),
    ).toEqual({
      kind: 'url',
      url: 'https://github.com/Acme/Widgets/pull/42',
      number: 42,
    });
    for (const invalid of [
      '',
      '0',
      '#0',
      '-1',
      'abc',
      'ftp://x/o/r/pull/1',
      'https://github.com/o/r/pull/12x',
      'https://github.com/o%20--yes/r/pull/12',
    ]) {
      expect(parseAutofixPrInput(invalid)).toBeNull();
    }
  });
});

describe('indexAutofixPrWatches and helpers', () => {
  // 【補足】indexAutofixPrWatches は「ワークスペース ID → watch 一覧」の Map（第 1 引数）と
  // 「ワークスペース ID → 作業ディレクトリ」の Map（第 2 引数）から、PR ごとの集約インデックスを作る。
  // 同じクローン（root が同じ）を指すリンクされたチェックアウト（git worktree 等）は 1 つと数え、
  // 別クローンの watch は状態と要対応件数を合算する。ここでは:
  //   - クローン A（'' と 'linked-a' は同じ root）: 待機中で要対応 1 件 → 重複を除いて 1 件
  //   - クローン B: 修正中 → PR 全体の phase は fixing、作業ディレクトリは B の '/w/second'
  it('deduplicates linked checkouts of the same clone and aggregates needsHuman across independent clones', () => {
    const idleWithNeedsHuman = watch({
      checkedRecently: false,
      needsHuman: [
        { sha: 'a'.repeat(40), at: '2026-11-28T00:00:00Z', text: 'Clone A' },
      ],
    });
    const fixingCloneB = watch({
      fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
      needsHuman: [],
    });
    const index = indexAutofixPrWatches(
      new Map([
        [
          '',
          {
            available: true,
            root: '/clones/a',
            watches: [idleWithNeedsHuman],
          },
        ],
        [
          'linked-a',
          {
            available: true,
            root: '/clones/a',
            watches: [idleWithNeedsHuman],
          },
        ],
        [
          'clone-b',
          {
            available: true,
            root: '/clones/b',
            watches: [fixingCloneB],
          },
        ],
      ]),
      new Map([
        ['', '/w/main'],
        ['linked-a', '/w/linked-a'],
        ['clone-b', '/w/second'],
      ]),
    );
    const found = findWatchForPr(index, 'https://GITHUB.com/O/R/pull/12/');
    expect(found?.phase).toBe('fixing');
    expect(found?.workspaceCwd).toBe('/w/second');
    // Same-clone linked checkout counted once; independent clone A's needsHuman preserved!
    // （訳）同じクローンのリンクされたチェックアウトは 1 回だけ数える。独立したクローン A の要対応は保持される。
    expect(found?.needsHumanCount).toBe(1);
    expect(summarizeAutofixPrWatches(index)).toEqual({
      activeCount: 1,
      needsHumanCount: 1,
    });
    expect(
      findWatchForPr(index, 'https://github.com/other/repo/pull/12'),
    ).toBeUndefined();
  });

  // 【補足】PR がマージ/クローズされたら、他のクローンでまだ監視中の情報が遅れて残っていても
  // PR 全体は merged と表示し、アクティブ数・要対応数には数えない（もう対応不要なため）。
  it('ranks PR terminal states (merged/closed) above per-clone live watches across clones', () => {
    const mergedCloneA = watch({
      stopped: 'merged',
      checkedRecently: false,
      needsHuman: [],
    });
    const laggingWatchingCloneB = watch({
      checkedRecently: true,
      needsHuman: [
        { sha: 'a'.repeat(40), at: '2026-11-28T00:00:00Z', text: 'Stale' },
      ],
    });
    const index = indexAutofixPrWatches(
      new Map([
        ['a', { available: true, root: '/clones/a', watches: [mergedCloneA] }],
        [
          'b',
          {
            available: true,
            root: '/clones/b',
            watches: [laggingWatchingCloneB],
          },
        ],
      ]),
    );
    const entry = findWatchForPr(index, 'https://github.com/o/r/pull/12');
    expect(entry?.phase).toBe('merged');
    expect(entry?.activeCloneCount).toBe(0);
    expect(entry?.needsHumanCount).toBe(0);
    expect(summarizeAutofixPrWatches(index)).toEqual({
      activeCount: 0,
      needsHumanCount: 0,
    });
  });

  it('distinguishes active watch phases and open PR states', () => {
    expect(isWatchActivePhase('watching')).toBe(true);
    expect(isWatchActivePhase('fixing')).toBe(true);
    expect(isWatchActivePhase('abandonedFix')).toBe(true);
    expect(isWatchActivePhase('idle')).toBe(false);
    expect(isWatchActivePhase('ended')).toBe(false);
    expect(isWatchActivePhase('merged')).toBe(false);

    expect(isPrOpenForAutofix('open')).toBe(true);
    expect(isPrOpenForAutofix('draft')).toBe(true);
    expect(isPrOpenForAutofix(undefined)).toBe(true);
    expect(isPrOpenForAutofix('merged')).toBe(false);
    expect(isPrOpenForAutofix('closed')).toBe(false);
  });

  // 【補足】全体の集計（アクティブ数・要対応数）と、セッションに紐づく PR 群のバッジ状態を検証する。
  // 終了済み watch に残った古い要対応は数えない。セッション単位では「要対応」>「修正中」の順で
  // 目立つ状態を 1 つ返し、マージ済み PR はバッジに寄与しない。
  it('summarizes active watches, needsHuman counts, and per-session PR watch status', () => {
    const watching = watch({ pr: 10, url: 'https://github.com/o/r/pull/10' });
    const fixing = watch({
      pr: 11,
      url: 'https://github.com/o/r/pull/11',
      fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
    });
    const waitingIdle = watch({
      pr: 12,
      url: 'https://github.com/o/r/pull/12',
      checkedRecently: false,
      needsHuman: [
        { sha: 'a'.repeat(40), at: '2026-11-28T00:00:00Z', text: 'Decide A' },
        { sha: 'a'.repeat(40), at: '2026-11-28T00:01:00Z', text: 'Decide B' },
      ],
    });
    const endedWithOldNeedsHuman = watch({
      pr: 13,
      url: 'https://github.com/o/r/pull/13',
      ended: { at: '2026-11-28T00:00:00Z', reason: 'stopped' },
      needsHuman: [
        { sha: 'a'.repeat(40), at: '2026-11-28T00:00:00Z', text: 'Old' },
      ],
    });
    const index = indexAutofixPrWatches(
      new Map([
        [
          '',
          {
            available: true,
            watches: [watching, fixing, waitingIdle, endedWithOldNeedsHuman],
          },
        ],
      ]),
    );

    expect(summarizeAutofixPrWatches(index)).toEqual({
      activeCount: 2,
      needsHumanCount: 2,
    });
    expect(getWatchActiveStatus(endedWithOldNeedsHuman)).toBeNull();
    expect(
      summarizeSessionPrWatchStatus(index, [
        { url: 'https://github.com/o/r/pull/10', state: 'open' },
        { url: 'https://github.com/o/r/pull/11', state: 'open' },
      ]),
    ).toEqual({ status: 'fixing', needsHumanCount: 0 });
    // Merged PRs do not contribute a watch badge.
    // （訳）マージ済みの PR は監視バッジに寄与しない。
    expect(
      summarizeSessionPrWatchStatus(index, [
        { url: 'https://github.com/o/r/pull/12', state: 'merged' },
      ]),
    ).toBeNull();
    expect(
      summarizeSessionPrWatchStatus(index, [
        { url: 'https://github.com/o/r/pull/10', state: 'open' },
        { url: 'https://github.com/o/r/pull/12', state: 'open' },
        // Duplicate PR binding with trailing slash / case difference must not double-count needsHuman.
        // （訳）末尾スラッシュや大文字小文字が違うだけの重複した PR 紐づけで、要対応を二重に数えてはならない。
        { url: 'https://GITHUB.com/O/R/pull/12/', state: 'open' },
      ]),
    ).toEqual({ status: 'needsHuman', needsHumanCount: 2 });
  });
});
