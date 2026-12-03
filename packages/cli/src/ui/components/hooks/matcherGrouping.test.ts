/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  HookEventName,
  HooksConfigSource,
  HookType,
} from '@qwen-code/qwen-code-core';
import type { HookEventDisplayInfo } from './types.js';
import {
  addConfigToMatcherGroup,
  getAllConfigs,
  normalizeMatcher,
} from './matcherGrouping.js';

// 【補足】このファイルの役割:
// フック設定を「マッチャーごとのグループ」にまとめるヘルパー（matcherGrouping.ts）の単体テスト。
// HooksManagementDialog.tsx が設定（ユーザー・プロジェクト・拡張・セッション）から読み込んだ
// フックを addConfigToMatcherGroup() で 1 件ずつ追加し、画面表示用の構造を組み立てる。
// - normalizeMatcher: 未指定・空・空白だけのマッチャーを全対象 '*' に正規化し、前後の空白を除く
// - addConfigToMatcherGroup(info, matcher, sequential, config, groupByMatcher = true):
//   同じマッチャーなら既存グループへ追加、新しいマッチャーなら末尾にグループを作成する
// - getAllConfigs: 全グループのフックを 1 つの配列に平坦化する

// 【補足】フックが 1 件も無い PreToolUse の表示情報を作る（各テストの出発点）。
function emptyHookInfo(): HookEventDisplayInfo {
  return {
    event: HookEventName.PreToolUse,
    shortDescription: '',
    description: '',
    exitCodes: [],
    matcherGroups: [],
  };
}

describe('normalizeMatcher', () => {
  it('returns "*" when matcher is undefined', () => {
    expect(normalizeMatcher(undefined)).toBe('*');
  });

  it('returns "*" when matcher is empty string', () => {
    expect(normalizeMatcher('')).toBe('*');
  });

  it('returns "*" when matcher is only whitespace', () => {
    expect(normalizeMatcher('   ')).toBe('*');
  });

  it('returns the trimmed matcher when set', () => {
    expect(normalizeMatcher(' Bash ')).toBe('Bash');
  });

  // 【補足】'Edit|Write' のような正規表現風のマッチャーは、そのままの文字列で 1 つのグループになる
  // （'Edit' と 'Write' に分解しない）。
  it('preserves regex-style matchers', () => {
    expect(normalizeMatcher('Edit|Write')).toBe('Edit|Write');
  });
});

describe('addConfigToMatcherGroup', () => {
  it('creates a new group for an unseen matcher', () => {
    const info = emptyHookInfo();

    addConfigToMatcherGroup(info, 'Bash', undefined, {
      config: { type: HookType.Command, command: '/x.sh' },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    });

    expect(info.matcherGroups).toHaveLength(1);
    expect(info.matcherGroups[0].matcher).toBe('Bash');
    expect(info.matcherGroups[0].configs).toHaveLength(1);
    expect(getAllConfigs(info)).toHaveLength(1);
  });

  // 【補足】設定元が違っても（User と Project）、マッチャーが同じなら 1 つのグループにまとめる。
  // 画面では [User, Project] Bash のように 1 行で表示される。
  it('reuses the existing group for the same matcher', () => {
    const info = emptyHookInfo();

    addConfigToMatcherGroup(info, 'Bash', undefined, {
      config: { type: HookType.Command, command: '/a.sh' },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    });
    addConfigToMatcherGroup(info, 'Bash', undefined, {
      config: { type: HookType.Command, command: '/b.sh' },
      source: HooksConfigSource.Project,
      sourceDisplay: 'Local Settings',
      enabled: true,
    });

    expect(info.matcherGroups).toHaveLength(1);
    expect(info.matcherGroups[0].configs).toHaveLength(2);
    expect(getAllConfigs(info)).toHaveLength(2);
  });

  it('buckets undefined / empty matchers into "*"', () => {
    const info = emptyHookInfo();

    addConfigToMatcherGroup(info, undefined, undefined, {
      config: { type: HookType.Command, command: '/a.sh' },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    });
    addConfigToMatcherGroup(info, '', undefined, {
      config: { type: HookType.Command, command: '/b.sh' },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    });

    expect(info.matcherGroups).toHaveLength(1);
    expect(info.matcherGroups[0].matcher).toBe('*');
    expect(info.matcherGroups[0].configs).toHaveLength(2);
  });

  // 【補足】グループだけでなく、格納される各フック設定の matcher も正規化後の値（'*'）になること。
  // 詳細画面は個々の設定の matcher を表示するため、ここが未定義のままだと表示がずれる。
  it('writes the normalized matcher onto the stored config', () => {
    const info = emptyHookInfo();

    addConfigToMatcherGroup(info, undefined, undefined, {
      config: { type: HookType.Command, command: '/x.sh' },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    });

    expect(getAllConfigs(info)[0].matcher).toBe('*');
    expect(info.matcherGroups[0].configs[0].matcher).toBe('*');
  });

  // 【補足】sequential は「グループ内のフックを並列でなく順番に実行する」指定。
  // グループ内に 1 件でも sequential: true があれば、グループ全体を true に引き上げる。
  it('promotes group.sequential to true when any handler is sequential', () => {
    const info = emptyHookInfo();

    addConfigToMatcherGroup(info, 'Bash', false, {
      config: { type: HookType.Command, command: '/a.sh' },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    });
    addConfigToMatcherGroup(info, 'Bash', true, {
      config: { type: HookType.Command, command: '/b.sh' },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    });

    expect(info.matcherGroups[0].sequential).toBe(true);
  });

  // 【補足】sequential が未指定（undefined）でも、グループ・各設定とも boolean の false に
  // そろえること。undefined のままだと表示側の判定や比較で扱いが分かれてしまう。
  it('normalizes missing sequential to a false boolean, not undefined', () => {
    const info = emptyHookInfo();

    addConfigToMatcherGroup(info, 'Bash', undefined, {
      config: { type: HookType.Command, command: '/a.sh' },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    });
    addConfigToMatcherGroup(info, 'Bash', false, {
      config: { type: HookType.Command, command: '/b.sh' },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    });

    expect(info.matcherGroups[0].sequential).toBe(false);
    expect(info.matcherGroups[0].sequential).not.toBe(undefined);
    const flat = getAllConfigs(info);
    expect(flat[0].sequential).toBe(false);
    expect(flat[1].sequential).toBe(false);
  });

  // 【補足】グループは追加された順（設定ファイルに書かれた順）に並び、アルファベット順などに
  // 並べ替えられないこと。
  it('preserves insertion order across matchers', () => {
    const info = emptyHookInfo();

    addConfigToMatcherGroup(info, 'Bash', undefined, {
      config: { type: HookType.Command, command: '/a.sh' },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    });
    addConfigToMatcherGroup(info, 'Edit|Write', undefined, {
      config: { type: HookType.Command, command: '/b.sh' },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    });
    addConfigToMatcherGroup(info, undefined, undefined, {
      config: { type: HookType.Command, command: '/c.sh' },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    });

    expect(info.matcherGroups.map((g) => g.matcher)).toEqual([
      'Bash',
      'Edit|Write',
      '*',
    ]);
  });

  // 【補足】第 5 引数 groupByMatcher=false（マッチャー非対応イベント用）のときは、
  // 渡されたマッチャー（'A' / 'B'）を無視して全件を '*' の 1 グループに入れ、
  // 元の順番（first → second → third）を保つこと。マッチャーで分けると A, A, B の順に
  // 並び替わり、実際の実行順と画面の並びが食い違ってしまう。
  it('keeps non-matcher events in original handler order', () => {
    const info = emptyHookInfo();

    addConfigToMatcherGroup(
      info,
      'A',
      undefined,
      {
        config: { type: HookType.Command, command: '/first.sh' },
        source: HooksConfigSource.User,
        sourceDisplay: 'User Settings',
        enabled: true,
      },
      false,
    );
    addConfigToMatcherGroup(
      info,
      'B',
      undefined,
      {
        config: { type: HookType.Command, command: '/second.sh' },
        source: HooksConfigSource.User,
        sourceDisplay: 'User Settings',
        enabled: true,
      },
      false,
    );
    addConfigToMatcherGroup(
      info,
      'A',
      undefined,
      {
        config: { type: HookType.Command, command: '/third.sh' },
        source: HooksConfigSource.User,
        sourceDisplay: 'User Settings',
        enabled: true,
      },
      false,
    );

    expect(info.matcherGroups).toHaveLength(1);
    expect(info.matcherGroups[0].matcher).toBe('*');
    expect(
      getAllConfigs(info).map((config) =>
        config.config.type === HookType.Command ? config.config.command : '',
      ),
    ).toEqual(['/first.sh', '/second.sh', '/third.sh']);
  });
});
