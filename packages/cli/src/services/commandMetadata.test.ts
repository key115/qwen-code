/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commandMetadata.ts（スラッシュコマンドの表示用メタデータ関数群）の単体テスト。
// - 出どころバッジ（getCommandSourceBadge）、/help のグループ分け（getCommandSourceGroup）、
//   対応モード表記（formatSupportedModes）、表示名（getCommandDisplayName）、サブコマンド名一覧、
//   拡張機能の所有者ラベル（extensionOwnerLabel）を、入力パターンごとに期待文字列で確認する。
// - これらは ui/components/Help.tsx（/help）や ui/hooks/useSlashCompletion.ts（補完ポップアップ）の
//   表示に直結するため、表示文字列や幅の上限（MAX_EXTENSION_OWNER_LABEL_WIDTH）の回帰を防ぐ目的がある。
// 純粋関数のテストなのでモックは使わない。

import { describe, it, expect } from 'vitest';
import {
  getCommandSourceBadge,
  getCommandSourceGroup,
  formatSupportedModes,
  getCommandDisplayName,
  getCommandSubcommandNames,
  MAX_EXTENSION_OWNER_LABEL_WIDTH,
  extensionOwnerLabel,
} from './commandMetadata.js';
import type { SlashCommand } from '../ui/commands/types.js';
import { CommandKind } from '../ui/commands/types.js';

// 【補足】テスト用の SlashCommand を作るヘルパー。既定値（組み込みコマンド）にテストごとの差分
// （overrides）をスプレッド構文で上書きする。`Partial<T>` は T の全プロパティを省略可能にした型。
// `as unknown as SlashCommand` は必須プロパティが揃っていなくても型検査を通すための二段キャスト
// （Java のような実行時チェックは行われない）。
function makeCmd(overrides: Partial<SlashCommand> = {}): SlashCommand {
  return {
    name: 'test',
    description: 'Test command',
    kind: CommandKind.BUILT_IN,
    source: 'builtin-command',
    ...overrides,
    action: async () => {},
  } as unknown as SlashCommand;
}

// ---------------------------------------------------------------------------
// getCommandSourceBadge
// ---------------------------------------------------------------------------
// 【補足】（区切り見出しの訳）getCommandSourceBadge のテスト。
// 出どころ（source）ごとのバッジ文字列を確認する。重要なのは、分岐の判断に表示用の sourceLabel
// （ローカライズされうる）ではなく sourceDetail（'user' / 'project' / 'extension'）を使うこと。
// 例えば sourceLabel が中国語の '用户' でも sourceDetail='user' なら [User] になる。
describe('getCommandSourceBadge', () => {
  it('returns null for builtin-command', () => {
    expect(
      getCommandSourceBadge(makeCmd({ source: 'builtin-command' })),
    ).toBeNull();
  });

  it('returns [Skill] for bundled-skill', () => {
    expect(getCommandSourceBadge(makeCmd({ source: 'bundled-skill' }))).toBe(
      '[Skill]',
    );
  });

  // 【補足】sourceLabel が 'User' でも sourceDetail が無ければ [User] にはならず [Custom]。
  // ラベル文字列の照合に頼らないことの確認。
  it('returns [Custom] for skill-dir-command with User label but no source detail', () => {
    expect(
      getCommandSourceBadge(
        makeCmd({ source: 'skill-dir-command', sourceLabel: 'User' }),
      ),
    ).toBe('[Custom]');
  });

  it('returns [User] for localized skill-dir-command with user source detail', () => {
    expect(
      getCommandSourceBadge(
        makeCmd({
          source: 'skill-dir-command',
          sourceLabel: '用户',
          sourceDetail: 'user',
        }),
      ),
    ).toBe('[User]');
  });

  it('returns [Custom] for skill-dir-command with Project label but no source detail', () => {
    expect(
      getCommandSourceBadge(
        makeCmd({ source: 'skill-dir-command', sourceLabel: 'Project' }),
      ),
    ).toBe('[Custom]');
  });

  it('returns [Project] for localized skill-dir-command with project source detail', () => {
    expect(
      getCommandSourceBadge(
        makeCmd({
          source: 'skill-dir-command',
          sourceLabel: '项目',
          sourceDetail: 'project',
        }),
      ),
    ).toBe('[Project]');
  });

  it('returns [Custom] for skill-dir-command with other label', () => {
    expect(
      getCommandSourceBadge(
        makeCmd({ source: 'skill-dir-command', sourceLabel: 'Other' }),
      ),
    ).toBe('[Custom]');
  });

  it('returns [Plugin] for plugin-command with Extension: prefix but no source detail', () => {
    // `sourceDetail` — not the wording of a display label — is what routes the
    // decision, so a command that never declared itself an extension still
    // reads as a plugin.
    //
    // 日本語
    // 判断を振り分けるのは表示ラベルの文言ではなく `sourceDetail`。そのため、自分を拡張機能だと
    // 宣言していないコマンドは（ラベルが 'Extension:' で始まっていても）プラグインとして扱われる。
    expect(
      getCommandSourceBadge(
        makeCmd({ source: 'plugin-command', sourceLabel: 'Extension: my-ext' }),
      ),
    ).toBe('[Plugin]');
  });

  // 【補足】拡張機能のコマンドは、ローダーが付けた sourceLabel（ローカライズ済み '扩展：my-ext' でも）を
  // そのまま角括弧で囲んでバッジにする。
  it('badges an extension command with its owner, localization and all', () => {
    expect(
      getCommandSourceBadge(
        makeCmd({
          source: 'plugin-command',
          sourceLabel: '扩展：my-ext',
          sourceDetail: 'extension',
        }),
      ),
    ).toBe('[扩展：my-ext]');
  });

  it('badges an extension skill command with its owner', () => {
    expect(
      getCommandSourceBadge(
        makeCmd({
          source: 'plugin-command',
          sourceLabel: extensionOwnerLabel({
            name: 'rust',
            displayName: 'Rust',
          }),
          sourceDetail: 'extension',
        }),
      ),
    ).toBe('[Extension: Rust]');
  });

  it('bounds the badge so a long display name cannot widen the label column', () => {
    // The popup sizes its label column to the longest row and renders the
    // badge in a `flexShrink: 0` box, so an unbounded display name squeezes
    // the description column instead of truncating.
    //
    // 日本語
    // ポップアップはラベル列の幅を最長の行に合わせ、バッジを `flexShrink: 0` のボックスで描画する。
    // そのため上限の無い表示名は切り詰められず、説明列を押しつぶしてしまう。
    // 【補足】ラベル部分は端末の列幅 35（MAX_EXTENSION_OWNER_LABEL_WIDTH）で「…」付きに切り詰められ、
    // 角括弧 2 文字を足した 37 文字がバッジ全体の長さになる。
    const badge = getCommandSourceBadge(
      makeCmd({
        source: 'plugin-command',
        sourceLabel: extensionOwnerLabel({
          displayName: 'Alibaba Cloud Database Suite for Production Workloads',
        }),
        sourceDetail: 'extension',
      }),
    );

    expect(badge).toBe('[Extension: Alibaba Cloud Database …]');
    expect(badge?.length).toBe(MAX_EXTENSION_OWNER_LABEL_WIDTH + 2);
  });

  // 【補足】ワークフローコマンドは拡張機能由来のときだけ所有者バッジ（同じ幅上限つき）を付け、
  // プロジェクトのワークフローはバッジなし（null）であることを確認する。
  it('badges an extension workflow command with its owner and leaves project workflows unbadged', () => {
    expect(
      getCommandSourceBadge(
        makeCmd({
          source: 'workflow-command',
          sourceLabel: 'Extension: Google Cloud',
          sourceDetail: 'extension',
        }),
      ),
    ).toBe('[Extension: Google Cloud]');
    const long = getCommandSourceBadge(
      makeCmd({
        source: 'workflow-command',
        sourceLabel: extensionOwnerLabel({
          displayName: 'Alibaba Cloud Database Suite for Production Workloads',
        }),
        sourceDetail: 'extension',
      }),
    );
    expect(long).toBe('[Extension: Alibaba Cloud Database …]');
    expect(long?.length).toBe(MAX_EXTENSION_OWNER_LABEL_WIDTH + 2);
    expect(
      getCommandSourceBadge(
        makeCmd({
          source: 'workflow-command',
          sourceLabel: 'Workflow',
          sourceDetail: 'project',
        }),
      ),
    ).toBeNull();
  });

  it('falls back to [Extension] for an extension command with no owner label', () => {
    expect(
      getCommandSourceBadge(
        makeCmd({
          source: 'plugin-command',
          sourceDetail: 'extension',
          sourceLabel: undefined,
        }),
      ),
    ).toBe('[Extension]');
  });

  it('returns [Plugin] for plugin-command without Extension: prefix', () => {
    expect(
      getCommandSourceBadge(
        makeCmd({ source: 'plugin-command', sourceLabel: 'My Plugin' }),
      ),
    ).toBe('[Plugin]');
  });

  it('returns [MCP] for mcp-prompt', () => {
    expect(getCommandSourceBadge(makeCmd({ source: 'mcp-prompt' }))).toBe(
      '[MCP]',
    );
  });

  // 【補足】型上ありえない source を `as` で無理に渡し、switch の default 分岐が null を返すことを確認する。
  it('returns null for unknown source (default branch)', () => {
    expect(
      getCommandSourceBadge(
        makeCmd({ source: 'unknown-source' as SlashCommand['source'] }),
      ),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// getCommandSourceGroup
// ---------------------------------------------------------------------------
// 【補足】（区切り見出しの訳）getCommandSourceGroup のテスト。
// /help でのグループ key と表示順 order（組み込み 0 → 同梱スキル 1 → カスタム 2 → プラグイン 3 →
// MCP 4 → その他 5）が source ごとに正しいかを確認する。
describe('getCommandSourceGroup', () => {
  it('returns built-in group for builtin-command', () => {
    const g = getCommandSourceGroup(makeCmd({ source: 'builtin-command' }));
    expect(g.key).toBe('built-in');
    expect(g.order).toBe(0);
  });

  it('returns bundled-skill group', () => {
    const g = getCommandSourceGroup(makeCmd({ source: 'bundled-skill' }));
    expect(g.key).toBe('bundled-skill');
    expect(g.order).toBe(1);
  });

  it('returns custom group for skill-dir-command', () => {
    const g = getCommandSourceGroup(makeCmd({ source: 'skill-dir-command' }));
    expect(g.key).toBe('custom');
    expect(g.order).toBe(2);
  });

  it('returns plugin group for plugin-command', () => {
    const g = getCommandSourceGroup(makeCmd({ source: 'plugin-command' }));
    expect(g.key).toBe('plugin');
    expect(g.order).toBe(3);
  });

  it('returns mcp group for mcp-prompt', () => {
    const g = getCommandSourceGroup(makeCmd({ source: 'mcp-prompt' }));
    expect(g.key).toBe('mcp');
    expect(g.order).toBe(4);
  });

  it('returns other group for unknown source', () => {
    const g = getCommandSourceGroup(
      makeCmd({ source: 'unknown-source' as SlashCommand['source'] }),
    );
    expect(g.key).toBe('other');
    expect(g.order).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// formatSupportedModes
// ---------------------------------------------------------------------------
// 【補足】（区切り見出しの訳）formatSupportedModes のテスト。
// 対話（interactive）・非対話（non_interactive）・ACP の組み合わせに応じて、まとめ表記
// （[all] / [headless] / [interactive]）か個別の短縮表記（[i] [ni] [acp]）になることを確認する。
describe('formatSupportedModes', () => {
  it('returns [all] when all three modes are present', () => {
    const cmd = makeCmd({
      supportedModes: ['interactive', 'non_interactive', 'acp'],
    });
    expect(formatSupportedModes(cmd)).toBe('[all]');
  });

  it('returns [headless] when non_interactive and acp but not interactive', () => {
    const cmd = makeCmd({
      supportedModes: ['non_interactive', 'acp'],
    });
    expect(formatSupportedModes(cmd)).toBe('[headless]');
  });

  it('returns [interactive] when only interactive mode', () => {
    const cmd = makeCmd({ supportedModes: ['interactive'] });
    expect(formatSupportedModes(cmd)).toBe('[interactive]');
  });

  it('formats individual modes with short tokens', () => {
    const cmd = makeCmd({ supportedModes: ['interactive', 'acp'] });
    const result = formatSupportedModes(cmd);
    expect(result).toContain('[i]');
    expect(result).toContain('[acp]');
  });
});

// ---------------------------------------------------------------------------
// getCommandDisplayName
// ---------------------------------------------------------------------------
// 【補足】（区切り見出しの訳）getCommandDisplayName のテスト。
// 接頭辞（'/'）の付与、一致したエイリアスの "(alias: x)" 表記、altNames の列挙、
// includeAliases=false による省略を確認する。
describe('getCommandDisplayName', () => {
  it('returns plain name with prefix', () => {
    const cmd = makeCmd({ name: 'review' });
    expect(getCommandDisplayName(cmd, { prefix: '/' })).toBe('/review');
  });

  it('appends matched alias when provided', () => {
    const cmd = makeCmd({ name: 'stats', altNames: ['usage'] });
    expect(
      getCommandDisplayName(cmd, { prefix: '/', matchedAlias: 'usage' }),
    ).toBe('/stats (alias: usage)');
  });

  it('appends altNames when includeAliases not false', () => {
    const cmd = makeCmd({ name: 'stats', altNames: ['usage', 'u'] });
    expect(getCommandDisplayName(cmd)).toBe('stats (usage, u)');
  });

  it('omits altNames when includeAliases is false', () => {
    const cmd = makeCmd({ name: 'stats', altNames: ['usage'] });
    expect(getCommandDisplayName(cmd, { includeAliases: false })).toBe('stats');
  });

  it('returns plain name when no altNames', () => {
    const cmd = makeCmd({ name: 'clear', altNames: undefined });
    expect(getCommandDisplayName(cmd)).toBe('clear');
  });
});

// ---------------------------------------------------------------------------
// getCommandSubcommandNames
// ---------------------------------------------------------------------------
// 【補足】（区切り見出しの訳）getCommandSubcommandNames のテスト。
// サブコマンドが無ければ空配列、hidden: true のサブコマンドは一覧から除外されることを確認する。
describe('getCommandSubcommandNames', () => {
  it('returns empty array when no subCommands', () => {
    expect(getCommandSubcommandNames(makeCmd())).toEqual([]);
  });

  it('returns names of non-hidden subCommands', () => {
    const cmd = makeCmd({
      subCommands: [
        { name: 'add', hidden: false } as SlashCommand,
        { name: 'remove', hidden: true } as SlashCommand,
        { name: 'list', hidden: false } as SlashCommand,
      ],
    });
    expect(getCommandSubcommandNames(cmd)).toEqual(['add', 'list']);
  });
});

// ---------------------------------------------------------------------------
// extensionOwnerLabel
// ---------------------------------------------------------------------------
// 【補足】（区切り見出しの訳）extensionOwnerLabel のテスト。
// 優先順位「displayName → name → 'unknown'」と、空文字の displayName を未指定扱いにする
// （`??` ではなく `||` を使っている）実装を確認する。
describe('extensionOwnerLabel', () => {
  it('derives the owner from the display name and falls back to the id', () => {
    expect(extensionOwnerLabel({ name: 'rust', displayName: 'Rust' })).toBe(
      'Extension: Rust',
    );
    expect(extensionOwnerLabel({ name: 'rust' })).toBe('Extension: rust');
  });

  it('names an unknown owner rather than an empty label', () => {
    // A row whose extension fields were never populated still has to say it
    // came from an extension; a bare `Extension:` reads as a formatting bug.
    //
    // 日本語
    // 拡張機能のフィールドが一度も設定されなかった行でも、拡張機能由来であることは示す必要がある。
    // `Extension:` だけだと表示の不具合に見えてしまう。
    expect(extensionOwnerLabel({})).toBe('Extension: unknown');
  });

  it('treats an empty display name as no display name', () => {
    // `"displayName": ""` in a manifest is legal and reaches here as an empty
    // string, so an `??` fallback would print `Extension: ` with no owner.
    //
    // 日本語
    // マニフェストでの `"displayName": ""` は合法で、空文字列のままここに届く。そのため `??` による
    // フォールバックだと、所有者名の無い `Extension: ` が表示されてしまう。
    expect(extensionOwnerLabel({ name: 'rust', displayName: '' })).toBe(
      'Extension: rust',
    );
    expect(extensionOwnerLabel({ displayName: '' })).toBe('Extension: unknown');
  });
});
