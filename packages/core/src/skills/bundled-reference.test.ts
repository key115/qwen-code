/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The read cache is one map shared by every bundled reference in the process,
 * so the skill name is the only thing keeping two references apart. Both are
 * reachable in a single session — `config.ts` registers `AgentTool`
 * unconditionally and `WorkflowTool` on the same `Config` — and whichever tool
 * is constructed first populates the entry the other then reads. A cache
 * narrowed back to the single slot this map was extracted from therefore
 * inlines one tool's reference into the other's description, silently.
 *
 * These cases read both references through one module instance, on purpose and
 * in both orders. Each order gets a cold cache of its own — one
 * `vi.resetModules()` per case, then one re-import, so the two reads of a case
 * share a single fresh instance. The reset has to stay per case rather than per
 * read: a fresh registry for every read would hand each one an empty cache and
 * let a single-slot cache pass, which is the failure being pinned.
 * (`workflow-authoring-skill.test.ts` does reset, for the opposite reason — it
 * needs the cache cold to exercise a failed read.)
 *
 * 日本語
 * 読み込みキャッシュ（read cache）はプロセス内のすべての同梱（bundled）リファレンスで共有される
 * 1 つの Map なので、2 つのリファレンスを区別しているのはスキル名だけである。1 つのセッションで
 * 両方に到達しうる — `config.ts` は `AgentTool` を無条件に、`WorkflowTool` も同じ `Config` に登録する —
 * ため、先に生成されたツールがエントリを埋め、もう一方がそれを読む。もしキャッシュを、この Map の
 * 抽出元だった「1 スロットだけ」の実装に戻してしまうと、片方のツールのリファレンスがもう片方の
 * 説明文に黙って埋め込まれてしまう。
 *
 * そこで以下のケースは、意図的に 1 つのモジュールインスタンス経由で、両方の順序で両リファレンスを読む。
 * 順序ごとに独自の冷えた（空の）キャッシュを用意する — ケースごとに `vi.resetModules()` を 1 回、
 * 再 import を 1 回行い、そのケース内の 2 回の読み込みが同じ新しいインスタンスを共有するようにする。
 * リセットは「読み込みごと」ではなく「ケースごと」でなければならない。読み込みごとに新しい
 * モジュールレジストリを渡すと毎回空のキャッシュになり、1 スロット実装でもテストが通ってしまう
 * （それこそが検出したい失敗）。
 * （`workflow-authoring-skill.test.ts` もリセットするが、理由は逆で、読み込み失敗を試すために
 * キャッシュを冷えた状態にする必要があるから。）
 *
 * 【補足】このファイルの役割: `bundled-reference.ts` の readBundledReference()（同梱スキルの
 * SKILL.md 本文を読み込んでキャッシュする関数）と resolveBundledReferenceRoute()（ツール説明文に
 * リファレンスをどう載せるかを決める関数）のテスト。AgentTool / WorkflowTool がツール説明文を
 * 組み立てるときにこれらを使うため、キャッシュの取り違えはモデルに渡るプロンプトの誤りに直結する。
 * 【補足】`vi.resetModules()` は vitest のモジュールキャッシュを消す関数で、直後の動的 `import()` で
 * モジュールが再評価され、モジュールスコープの変数（ここではキャッシュ Map）が初期化される。
 * Java でいえばクラスローダーを作り直して static フィールドを初期化し直すイメージ。
 */

import { describe, expect, it, vi } from 'vitest';
import { AGENT_DELEGATION_SKILL_NAME } from './agent-delegation-skill.js';
import {
  readBundledReference,
  resolveBundledReferenceRoute,
} from './bundled-reference.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { WORKFLOW_AUTHORING_SKILL_NAME } from './workflow-authoring-skill.js';

/** First body line of each reference, after the frontmatter is stripped. （フロントマター除去後の、各リファレンス本文の 1 行目） */
const WORKFLOW_ANCHOR = '# Workflow authoring reference';
const DELEGATION_ANCHOR = '# Delegation prompt reference';

const REFERENCES = [
  [WORKFLOW_AUTHORING_SKILL_NAME, WORKFLOW_ANCHOR, DELEGATION_ANCHOR],
  [AGENT_DELEGATION_SKILL_NAME, DELEGATION_ANCHOR, WORKFLOW_ANCHOR],
] as const;
// 【補足】各要素は [スキル名, 自分の本文に含まれるべき見出し, 含まれてはいけない相手側の見出し]。
// `as const` でタプル型（読み取り専用・各位置の型が固定）になり、分割代入した値の型が保たれる。

describe('readBundledReference', () => {
  /**
   * Both orders, because a single-slot cache is wrong in whichever order it is
   * filled: the second read returns the first reference's body. Asserting one
   * order would leave the other half of the collision unmeasured.
   *
   * 日本語
   * 両方の順序で試す。1 スロットのキャッシュは、どちらの順序で埋めても誤り（2 回目の読み込みが
   * 1 回目のリファレンス本文を返す）になるため。片方の順序だけを検証すると、衝突のもう半分が
   * 測られないまま残る。
   * 【補足】`it.each` の各行 [ケース名, 先に読む index, 後に読む index] がテスト名の %s と引数になる。
   */
  it.each([
    ['workflow-authoring first', 0, 1],
    ['agent-delegation first', 1, 0],
  ])(
    'returns each skill its own body when %s',
    async (_case, firstIndex, secondIndex) => {
      const [firstName, firstAnchor, firstOther] = REFERENCES[firstIndex];
      const [secondName, secondAnchor, secondOther] = REFERENCES[secondIndex];

      // Cold per case: through the file-wide instance the second case would
      // find both entries already filled by the first and re-assert them, so
      // the order it names would never be the order actually filled.
      // ケースごとに冷えた状態にする: ファイル全体で共有するインスタンスを使うと、2 番目のケースは
      // 1 番目のケースで既に両エントリが埋まった状態を再確認するだけになり、ケース名が示す順序で
      // 実際にキャッシュが埋まることがなくなってしまう。
      vi.resetModules();
      const cold = await import('./bundled-reference.js');

      const first = cold.readBundledReference(firstName);
      const second = cold.readBundledReference(secondName);

      expect(first?.body).toContain(firstAnchor);
      expect(first?.body).not.toContain(firstOther);
      expect(second?.body).toContain(secondAnchor);
      expect(second?.body).not.toContain(secondOther);
    },
  );

  // 【補足】キャッシュがスキル名ごとに分かれていれば、本文だけでなく baseDir（SKILL.md の置き場所）も
  // スキル名に対応したディレクトリになるはず、という確認。
  it('caches per skill, so the base directory follows the name too', () => {
    for (const [name] of REFERENCES) {
      const reference = readBundledReference(name);

      expect(reference).not.toBeNull();
      expect(reference?.baseDir.endsWith(name)).toBe(true);
    }
  });

  // 【補足】同じスキルを 2 回読むと、2 回目はキャッシュから同一オブジェクト（toBe = 参照一致）が
  // 返ることを確認する。ディスクを毎回読み直していないことの検証。
  it('answers a repeated read from the cache with the same body', () => {
    for (const [name, anchor] of REFERENCES) {
      const first = readBundledReference(name);
      const second = readBundledReference(name);

      expect(second).toBe(first);
      expect(second?.body).toContain(anchor);
    }
  });
});

// 【補足】generated-ui スキルが設定で無効（bundledGeneratedUi.enabled=false）なら、SkillManager が
// 無い（本来なら 'inline' でツール説明文に全文を載せる）状況でも、リファレンスは 'withheld'（何も
// 載せない）になることを確認する。使えない書き込み機能をモデルに案内しないためのゲート。
describe('Generated UI bundled reference gate', () => {
  it('withholds an unavailable writer even when the reference would otherwise inline', () => {
    const config = makeFakeConfig({
      bundledGeneratedUi: { enabled: false },
      enabledSkillNamesProvider: () => new Set(['generated-ui']),
    });
    expect(config.getSkillManager()).toBeNull();
    expect(resolveBundledReferenceRoute(config, 'generated-ui')).toBe(
      'withheld',
    );
  });
});
