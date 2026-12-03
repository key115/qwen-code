/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: dangerous-rules.ts の「危険な allow ルール」の判定・除外・復元を検証する。
// auto モードでは、`Bash`（全コマンド許可）や `Bash(python:*)`（任意コード実行）や `Agent`（サブエージェントを
// 無審査で起動）のような広すぎる allow ルールがあると、LLM 分類器の審査を素通りしてしまう。そこで:
// - strip: auto モード突入時に危険ルールを外して退避（stash）する（session-permission-manager.ts から）。
// - restore: auto モード終了時に退避分を戻す。
// - filter: 退避せずに毎回の判定時に危険ルールを除いて評価する（tools/tool-checkers/rule-precedence.ts から）。
// 退避先（DangerousRuleStash）はセッションごとに 1 つ持つ。

import { beforeEach, describe, expect, it } from 'vitest';
import type { PermissionRules } from '../../manager/decision/index.js';
import {
  createDangerousRuleStash,
  filterDangerousAllowRules,
  isDangerousAgentPermission,
  isDangerousClassifierPermission,
  isDangerousShellPermission,
  restoreDangerousAllowRules,
  stripDangerousAllowRules,
  type DangerousRuleStash,
} from './dangerous-rules.js';

// 【補足】allow ルールだけを持つ PermissionRules を作る。キーは設定の出どころ（userSettings, projectSettings など）。
function rules(allow: Record<string, string[]>): PermissionRules {
  return { allow, deny: {}, ask: {} };
}

/** One session's stash, exactly as its `AutoClassifier` would hold one. （1 セッション分の退避先。`AutoClassifier` が保持するのと同じもの） */
let stash: DangerousRuleStash;

beforeEach(() => {
  stash = createDangerousRuleStash();
});

// 【補足】シェルの allow ルールが危険かどうかの判定。中身なし・`*`・インタプリタ接頭辞（python:*, node:* 等）が危険。
describe('isDangerousShellPermission', () => {
  it('treats a shell grant with no content as dangerous', () => {
    // Bare `Bash` allows every command, which is Yolo by another name.
    // 中身のない `Bash` はあらゆるコマンドを許可するので、実質的に Yolo（全自動許可）モードと同じ。
    expect(isDangerousShellPermission('Bash', undefined)).toBe(true);
    expect(isDangerousShellPermission('Bash', '')).toBe(true);
    expect(isDangerousShellPermission('Bash', '*')).toBe(true);
  });

  // 【補足】`python -c ...` 等で任意コードを実行できるため、インタプリタの接頭辞許可は危険扱い。
  it('treats an interpreter prefix as dangerous', () => {
    expect(isDangerousShellPermission('Bash', 'python:*')).toBe(true);
    expect(isDangerousShellPermission('Bash', 'node:*')).toBe(true);
  });

  // 【補足】特定コマンドに限定した許可（git status 等）は危険ではない。
  it('leaves an ordinary command grant alone', () => {
    expect(isDangerousShellPermission('Bash', 'git status')).toBe(false);
    expect(isDangerousShellPermission('Bash', 'npm test')).toBe(false);
  });

  it('says nothing about other tools', () => {
    expect(isDangerousShellPermission('Read', undefined)).toBe(false);
  });
});

// 【補足】Agent（サブエージェント起動）ツールの allow ルールは、対象指定の有無にかかわらず常に危険扱い。
describe('isDangerousAgentPermission', () => {
  it('treats any agent grant as dangerous, content or not', () => {
    // A subagent approved up front is a prompt the classifier never reads.
    // 事前承認されたサブエージェントへの指示（プロンプト）は、分類器が一度も読まないまま実行されてしまう。
    expect(isDangerousAgentPermission('Agent', undefined)).toBe(true);
    expect(isDangerousAgentPermission('Agent', 'Explore')).toBe(true);
  });

  it('says nothing about other tools', () => {
    expect(isDangerousAgentPermission('Read', undefined)).toBe(false);
  });
});

// 【補足】Bash / PowerShell / Agent の判定をまとめた総合判定。Read のようなツールは対象外。
describe('isDangerousClassifierPermission', () => {
  it('covers shell, powershell and agent together', () => {
    expect(isDangerousClassifierPermission('Bash', 'python:*')).toBe(true);
    expect(isDangerousClassifierPermission('PowerShell', '*')).toBe(true);
    expect(isDangerousClassifierPermission('Agent', undefined)).toBe(true);
    expect(isDangerousClassifierPermission('Read', '//repo/**')).toBe(false);
  });
});

// 【補足】判定のたびに危険ルールを除いた「評価用ルール集合」を作る関数（rule-precedence.ts が使用）。退避はしない。
describe('filterDangerousAllowRules', () => {
  // 【補足】除外対象が無ければ新しいオブジェクトを作らず同一参照を返す（toBe は参照の同一性 ≒ Java の ==）。
  it('keeps the original set when every grant is narrow', () => {
    const input = rules({ userSettings: ['Read', 'Bash(git status)'] });
    expect(filterDangerousAllowRules(input)).toBe(input);
    expect(filterDangerousAllowRules(rules({}))).toEqual(rules({}));
  });

  // 【補足】全ての出どころから危険ルールを除き、入力は変更しないこと。Object.freeze で入力を凍結しておき、
  // 万一書き換えようとすると例外になるようにして非破壊性を保証している。結果を再度 filter すると同一参照（冪等）。
  it('filters dangerous grants from every source without changing the input', () => {
    const allow = {
      policySettings: ['Bash'],
      userSettings: ['Bash(*)', 'Read'],
      projectSettings: ['Bash(python:*)'],
      localSettings: ['PowerShell(*)'],
      cliArg: ['Agent'],
      session: ['Agent(general-purpose)', 'Bash(npm test)'],
    };
    for (const grants of Object.values(allow)) Object.freeze(grants);
    const input = Object.freeze(rules(Object.freeze(allow)));
    const result = filterDangerousAllowRules(input);

    expect(result.allow).toEqual({
      policySettings: [],
      userSettings: ['Read'],
      projectSettings: [],
      localSettings: [],
      cliArg: [],
      session: ['Bash(npm test)'],
    });
    expect(input.allow).toBe(allow);
    expect(input.allow.session).toEqual([
      'Agent(general-purpose)',
      'Bash(npm test)',
    ]);
    expect(filterDangerousAllowRules(result)).toBe(result);
  });

  // 【補足】deny / ask ルールは安全側なので触らない。また filter は auto 突入時の退避内容を変えないため、
  // 後で restore すると突入時に退避した Bash(node:*) が正しく戻ること。
  it('never filters deny or ask rules and does not change the entry-time stash', () => {
    const original = rules({ userSettings: ['Bash(node:*)'] });
    const stripped = stripDangerousAllowRules(stash, original);
    const input = {
      ...stripped,
      allow: { session: ['Bash', 'Read'] },
      deny: { session: ['Bash(python:*)'] },
      ask: { session: ['Agent'] },
    };
    const result = filterDangerousAllowRules(input);

    expect(result.deny).toBe(input.deny);
    expect(result.ask).toBe(input.ask);
    expect(restoreDangerousAllowRules(stash, result).allow).toEqual({
      session: ['Read'],
      userSettings: ['Bash(node:*)'],
    });
  });
});

// 【補足】auto モード突入時の除外＋退避。
describe('stripDangerousAllowRules', () => {
  // 【補足】危険ルールが無ければ同一参照をそのまま返す。
  it('returns the set unchanged when nothing is dangerous', () => {
    const input = rules({ userSettings: ['Read', 'Bash(git status)'] });

    expect(stripDangerousAllowRules(stash, input)).toBe(input);
  });

  // 【補足】同じ出どころの中でも危険なものだけを外し、安全なルールは順序を保って残す。
  it('removes only the dangerous rules, keeping the rest of the source', () => {
    const result = stripDangerousAllowRules(
      stash,
      rules({ userSettings: ['Read', 'Bash(python:*)', 'Bash(git status)'] }),
    );

    expect(result.allow.userSettings).toEqual(['Read', 'Bash(git status)']);
  });

  it('strips across every source', () => {
    const result = stripDangerousAllowRules(
      stash,
      rules({ userSettings: ['Agent'], projectSettings: ['Bash'] }),
    );

    expect(result.allow.userSettings).toEqual([]);
    expect(result.allow.projectSettings).toEqual([]);
  });

  // 【補足】deny / ask はそのまま。
  it('does not touch deny or ask', () => {
    const input: PermissionRules = {
      allow: { userSettings: ['Bash'] },
      deny: { userSettings: ['WebFetch'] },
      ask: { userSettings: ['Edit'] },
    };

    const result = stripDangerousAllowRules(stash, input);

    expect(result.deny).toEqual(input.deny);
    expect(result.ask).toEqual(input.ask);
  });
});

// 【補足】auto モード終了時の復元。退避した分を戻しつつ、auto 中に変わったルールとも整合させる。
describe('restoreDangerousAllowRules', () => {
  // 【補足】外したものが元の出どころへ過不足なく戻ること（順序は問わないので sort して比較）。
  it('puts back exactly what was stripped', () => {
    const original = rules({
      userSettings: ['Read', 'Bash(python:*)'],
      projectSettings: ['Agent'],
    });

    const stripped = stripDangerousAllowRules(stash, original);
    const restored = restoreDangerousAllowRules(stash, stripped);

    expect(restored.allow.userSettings?.sort()).toEqual(
      ['Read', 'Bash(python:*)'].sort(),
    );
    expect(restored.allow.projectSettings).toEqual(['Agent']);
  });

  // 【補足】何も退避していなければ同一参照を返す（何もしない）。
  it('is a no-op when nothing was stripped', () => {
    const input = rules({ userSettings: ['Read'] });
    stripDangerousAllowRules(stash, input);

    expect(restoreDangerousAllowRules(stash, input)).toBe(input);
  });

  // 【補足】restore を 2 回呼んでも重複しないこと（1 回目で退避先が空になる想定）。
  it('does not duplicate rules when called twice', () => {
    const stripped = stripDangerousAllowRules(
      stash,
      rules({ userSettings: ['Bash'] }),
    );

    const once = restoreDangerousAllowRules(stash, stripped);
    const twice = restoreDangerousAllowRules(stash, once);

    expect(twice.allow.userSettings).toEqual(['Bash']);
  });

  // 【補足】auto 中にユーザーが追加したルール（Read）を消さずに、退避分と合わせて戻すこと。
  it('keeps rules added while Auto was active', () => {
    const stripped = stripDangerousAllowRules(
      stash,
      rules({ userSettings: ['Bash(python:*)'] }),
    );

    // The user allows something else while Auto is on, then leaves Auto.
    // auto モード中にユーザーが別のものを許可し、その後 auto モードを抜けるケース。
    const withNew = {
      ...stripped,
      allow: { ...stripped.allow, userSettings: ['Read'] },
    };
    const restored = restoreDangerousAllowRules(stash, withNew);

    expect(restored.allow.userSettings?.sort()).toEqual(
      ['Read', 'Bash(python:*)'].sort(),
    );
  });

  // 【補足】auto 中にユーザーが同じルールを手で書き直していた場合、復元で二重に追加しないこと。
  it('does not re-add a rule the user wrote again by hand', () => {
    const stripped = stripDangerousAllowRules(
      stash,
      rules({ userSettings: ['Agent'] }),
    );

    const rewritten = {
      ...stripped,
      allow: { ...stripped.allow, userSettings: ['Agent'] },
    };
    const restored = restoreDangerousAllowRules(stash, rewritten);

    expect(restored.allow.userSettings).toEqual(['Agent']);
  });
});

// 【補足】退避先がセッションごとに独立していることの検証（以前は共有スロットで混線するバグがあった）。
describe('per-session stash isolation', () => {
  it('does not hand one session the rules another session stashed', () => {
    // Two sessions in one process — the SDK daemon, or ACP beside a worker.
    // Both enter Auto, then both leave.
    // 1 つのプロセス内に 2 つのセッションがある状況 — SDK デーモン、またはワーカーと並ぶ ACP。
    // 両方が auto モードに入り、両方が抜ける。
    const sessionA = createDangerousRuleStash();
    const sessionB = createDangerousRuleStash();
    const aRules = rules({ userSettings: ['Bash(python:*)'] });
    const bRules = rules({ userSettings: ['Bash(node:*)'] });

    const aStripped = stripDangerousAllowRules(sessionA, aRules);
    const bStripped = stripDangerousAllowRules(sessionB, bRules);
    expect(aStripped.allow.userSettings).toEqual([]);
    expect(bStripped.allow.userSettings).toEqual([]);

    const aRestored = restoreDangerousAllowRules(sessionA, aStripped);
    const bRestored = restoreDangerousAllowRules(sessionB, bStripped);

    // Each gets its own back. A shared slot used to give B's rules to whoever
    // restored second, granting a session something it was never allowed.
    // それぞれが自分の退避分を取り戻す。以前の共有スロットでは、後から復元した側に B のルールが渡り、
    // 本来許可されていないものをそのセッションに与えてしまっていた。
    expect(aRestored.allow.userSettings).toEqual(['Bash(python:*)']);
    expect(bRestored.allow.userSettings).toEqual(['Bash(node:*)']);
  });
});
