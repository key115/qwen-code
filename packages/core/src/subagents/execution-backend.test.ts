/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: subagents/execution-backend.ts の単体テスト。サブエージェントを
// 「コンテナ（container）内で実行するか」を決める 2 つの関数を検証する。
// - resolveAgentExecutionBackend(config, definition): 運用者（operator）設定の下限（floor）と
//   エージェント定義の executionBackend を合わせて、最終的な実行先（'container' か undefined=ローカル）を決める。
// - parseAgentExecutionBackend(yaml): エージェント定義ファイルの frontmatter（YAML）から executionBackend を読む。
// 共通の方針は「不正・曖昧な宣言は黙って無視せず例外にする（fail closed）」。コンテナ実行を要求した
// エージェントが誤ってローカル実行されると隔離が効かなくなるため、"Refusing to run it locally" で止める。
// 両関数とも subagents/subagent-manager.ts（定義の読み込み時・実行時）から呼ばれる。
import { describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import type { SubagentConfig } from './types.js';
import {
  parseAgentExecutionBackend,
  resolveAgentExecutionBackend,
} from './execution-backend.js';

// 【補足】テスト共通のサブエージェント定義。executionBackend は持たない（＝定義側は希望を表明していない）。
const definition: SubagentConfig = {
  name: 'container-agent',
  description: 'Runs a task',
  systemPrompt: 'Complete the requested task.',
  level: 'project',
};

// 【補足】Config の必要なメソッドだけを持つ偽オブジェクトを作るヘルパー。
// floor: 運用者が強制する実行先（'container' なら全サブエージェントをコンテナで実行）。
// trusted: プロジェクトフォルダが信頼済み（trusted folder）かどうか。`as Config` は型合わせのキャスト。
function context(floor?: 'container', trusted = true): Config {
  return {
    getAgentExecutionBackend: () => floor,
    isTrustedFolder: () => trusted,
  } as Config;
}

describe('resolveAgentExecutionBackend', () => {
  // 【補足】定義が何も言わなければ運用者の floor（設定）がそのまま採用される。floor も無ければ undefined（ローカル実行）。
  it('retains the operator floor when a definition omits its preference', () => {
    expect(resolveAgentExecutionBackend(context('container'))).toBe(
      'container',
    );
    expect(resolveAgentExecutionBackend(context('container'), definition)).toBe(
      'container',
    );
    expect(resolveAgentExecutionBackend(context(), definition)).toBeUndefined();
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest に相当）。`%s` に level が入る。
  // どの定義レベルからでも「コンテナで実行したい」という要求は受け付ける。
  it.each(['session', 'project', 'user', 'extension', 'builtin'] as const)(
    'accepts a container requirement from a %s definition',
    (level) => {
      expect(
        resolveAgentExecutionBackend(context(), {
          ...definition,
          level,
          executionBackend: 'container',
        }),
      ).toBe('container');
    },
  );

  // 【補足】未信頼のプロジェクトにある定義が自らコンテナ実行を「選ぶ」ことは拒否する（信頼されていない設定が
  // 実行環境を選べないようにするため）。一方、定義が何も宣言しなければ運用者の floor で 'container' になる。
  it('requires trust for project selection even under an operator floor', () => {
    expect(() =>
      resolveAgentExecutionBackend(context('container', false), {
        ...definition,
        executionBackend: 'container',
      }),
    ).toThrow('untrusted project');
    expect(
      resolveAgentExecutionBackend(context('container', false), definition),
    ).toBe('container');
  });

  // 【補足】'container' 以外の値（null、大文字違い、前後空白、配列など）は、無視（＝ローカル実行に落ちる）せず
  // 例外にすることを確認する。`as unknown as SubagentConfig` は型的にあり得ない値をあえて渡すための二段キャスト。
  it.each(
    [
      null,
      false,
      0,
      '',
      'local',
      'docker',
      'Container',
      ' container ',
      [],
      {},
    ].map((executionBackend) => ({ executionBackend })),
  )(
    'rejects invalid raw session executionBackend=$executionBackend rather than dropping it',
    ({ executionBackend }) => {
      expect(() =>
        resolveAgentExecutionBackend(context('container'), {
          ...definition,
          level: 'session',
          executionBackend,
        } as unknown as SubagentConfig),
      ).toThrow('invalid executionBackend declaration');
    },
  );
});

describe('parseAgentExecutionBackend', () => {
  // 【補足】キーが引用符付きでも、YAML のアンカー/エイリアス（&backend / *backend）経由でも、値が 'container' なら有効。
  it('keeps the exact scalar and resolves valid aliases', () => {
    expect(
      parseAgentExecutionBackend('name: test\n"executionBackend": "container"'),
    ).toBe('container');
    expect(
      parseAgentExecutionBackend(
        'name: test\nbackend: &backend container\nexecutionBackend: *backend',
      ),
    ).toBe('container');
  });

  // 【補足】キーが存在するのに値が不正（空、null、別名のランタイム、配列/オブジェクト）なら例外。
  it.each([
    '',
    'null',
    'false',
    '0',
    '""',
    'local',
    'podman',
    '[container]',
    '{}',
  ])('rejects a present invalid YAML value %s', (value) => {
    expect(() =>
      parseAgentExecutionBackend(`name: Explore\nexecutionBackend: ${value}`),
    ).toThrow('invalid executionBackend declaration');
  });

  // 【補足】重複キー・タブインデント・構文エラー・未定義エイリアスなど、壊れた YAML に executionBackend が含まれる場合は
  // 推測で修復せず例外にする。壊れた定義を「たぶんこういう意味」と解釈するとコンテナ指定を取りこぼす恐れがあるため。
  it.each([
    'name: Explore\nname: Explore\nexecutionBackend: container',
    'name: Explore\nexecutionBackend: container\nexecutionBackend: local',
    'name: Explore\n\texecutionBackend: container',
    'name: Explore\ndescription: bad: yaml\nexecutionBackend: container',
    'name: Explore\nexecutionBackend: container\nbad: [',
    'name: Explore\nexecutionBackend: *missing',
  ])(
    'refuses malformed backend-bearing YAML without repairing it: %s',
    (yaml) => {
      expect(() => parseAgentExecutionBackend(yaml)).toThrow(
        'invalid executionBackend declaration',
      );
    },
  );

  // 【補足】`description: |` / `>` のブロックスカラー（複数行の説明文）内に `executionBackend: container` という
  // 文字列があっても、それは説明文であって宣言ではない（probeMatchInsideBlockScalar の判定）。
  // name の重複でパースエラーがあっても、宣言が無ければ undefined を返す。
  it.each(['|', '>'])(
    'does not interpret %s block-scalar prose as a declaration',
    (style) => {
      expect(
        parseAgentExecutionBackend(
          `name: test\nname: test\ndescription: ${style}\n  Explain configuration:\n  executionBackend: container\n  as an example.`,
        ),
      ).toBeUndefined();
    },
  );

  // 【補足】説明文内の一致が先にあっても、その後の本物の（タブ混じりで不正な）宣言を見逃さないこと。
  // 正規表現のマッチを 1 つでも「宣言」と判定すれば claimed になる実装（some）を確認している。
  it('does not let an earlier prose match hide a later malformed declaration', () => {
    expect(() =>
      parseAgentExecutionBackend(
        'name: Explore\ndescription: |\n  executionBackend: container\n\texecutionBackend: local',
      ),
    ).toThrow('invalid executionBackend declaration');
  });
});
