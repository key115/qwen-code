/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  HostedSkillCatalog,
  parseHostedSkills,
  readHostedSkills,
} from './hosted-skill-catalog.js';

// 【補足】このファイルの役割: hosted-skill-catalog.ts（Hosted セッションに公開する Skill カタログ）の
// 単体テスト。Skill は「名前・説明・本文（モデルへの指示テキスト）・基準ディレクトリ」を持つ
// 指示パッケージで、ユーザーは `/skill名` で、モデルは skill ツール呼び出しで起動する。
// 外部（永続ストア）から来る JSON を信用せず厳密に検証すること、公開時点の内容を固定して
// 後から変わらないこと、呼び出し可能範囲（ユーザー/モデル）の区別などを検証する。

// 【補足】テスト全体で使う正常な Skill の雛形。description の `<code>` は、指示文に埋め込む際に
// HTML エスケープされること（プロンプトのタグ構造を壊さないこと）の確認に使う。
const skill = {
  name: 'code-review',
  description: 'Review <code> changes.',
  body: 'Read references/review.md before reviewing.',
  base_directory: '.qwen/skills/code-review',
};

// 【補足】ユーザー入力から Skill 起動を検出する invocations() の検証。
// 入力の先頭（前後の空白・空行は許容）にある完全一致の `/名前` だけを起動とみなし、
// 接頭辞が似た名前（/code-reviewer）・文中の言及・未知コマンドに続くもの・`/name/path` は無視する。
it.each([
  ['/code-review inspect this', ['code-review']],
  ['  /code-review\n/code-review inspect this', ['code-review']],
  ['/code-reviewer inspect this', []],
  ['Explain /code-review', []],
  ['/unknown /code-review', []],
  ['/code-review/path', []],
])(
  'recognizes only exact leading published invocations in %s',
  (prompt, names) => {
    expect(new HostedSkillCatalog([skill]).invocations(prompt)).toEqual(names);
  },
);

// 【補足】カタログは構築時点の内容をコピーして固定する（source を後から書き換えても反映されない）。
// 指示文（instructions）には説明だけを載せ本文は載せない（本文は起動時に初めて読み込む）。
// skill ツールの関数宣言は enum で公開済みの名前だけを許可する。response() は基準ディレクトリと
// 本文を返し、毎回同じ結果になる。Skill が 0 件なら宣言も指示文も出さない（undefined）。
it('advertises only published descriptions and loads a fixed Workspace-relative body', () => {
  const source = [{ ...skill }];
  const catalog = new HostedSkillCatalog(source);
  source[0].body = 'Changed after publication.';
  expect(catalog.instructions()).toContain('Review &lt;code&gt; changes.');
  expect(catalog.instructions()).not.toContain(skill.body);
  expect(catalog.declaration()).toMatchObject({
    name: 'skill',
    parametersJsonSchema: {
      required: ['skill'],
      additionalProperties: false,
      properties: { skill: { enum: ['code-review'] } },
    },
  });
  const response = catalog.response({ skill: 'code-review' });
  expect(response).toContain(skill.base_directory);
  expect(response).toContain(skill.body);
  expect(catalog.response({ skill: 'code-review' })).toBe(response);
  expect(catalog.response({ skill: 'code-review' })).not.toContain(
    source[0].body,
  );
  expect(new HostedSkillCatalog([]).declaration()).toBeUndefined();
  expect(new HostedSkillCatalog([]).instructions()).toBeUndefined();
});

// 【補足】Hosted では未対応のフィールド（hooks / allowedTools / model / paths）や不正値を拒否する。
// - 名前: タグ風文字列や 129 文字以上
// - 説明・本文: バイト数上限超過（'界' は UTF-8 で 3 バイト）、空本文、壊れたサロゲート（不正な UTF-16）
// - base_directory: 絶対パス・`..`・空要素・`.`・バックスラッシュ・ドライブ指定・改行・コロン・
//   制御文字 U+0085 など。ワークスペース外のファイルを指させない（パストラバーサル対策）ため。
it.each([
  { ...skill, hooks: {} },
  { ...skill, allowedTools: ['Bash'] },
  { ...skill, model: 'fast' },
  { ...skill, paths: ['src/**'] },
  { ...skill, name: '<injected>' },
  { ...skill, name: 'a'.repeat(129) },
  { ...skill, description: '界'.repeat(1366) },
  { ...skill, body: '界'.repeat(174763) },
  { ...skill, body: '' },
  { ...skill, body: '\ud800' },
  { ...skill, description: '\udfff' },
  { ...skill, base_directory: '/tmp/private' },
  { ...skill, base_directory: '../private' },
  { ...skill, base_directory: 'a/../b' },
  { ...skill, base_directory: 'a//b' },
  { ...skill, base_directory: './a' },
  { ...skill, base_directory: 'a/.' },
  { ...skill, base_directory: 'a\\b' },
  { ...skill, base_directory: 'C:private' },
  { ...skill, base_directory: 'a\nb' },
  { ...skill, base_directory: 'a:b' },
  { ...skill, base_directory: 'a\u0085b' },
])('refuses unsupported or invalid published fields: %j', (entry) => {
  expect(() => parseHostedSkills([entry])).toThrow();
});

// 【補足】カタログ全体の制約: 名前の重複、件数上限（257 件は超過）、合計バイト数上限
// （512KiB × 5 = 2.5MiB は 2MiB 超過）を拒否する。skill ツールの引数も厳格で、空・配列・未知の名前・
// 余分なオプション（args / model）は validationError() が文字列を返し、response() は例外を投げる。
// base_directory が無い Skill はセッションの作業ディレクトリ（.）を基準として返す。
it('refuses duplicate names, item and total byte limits, and unsupported invocation options', () => {
  expect(() => parseHostedSkills([skill, skill])).toThrow();
  expect(() =>
    parseHostedSkills(
      Array.from({ length: 257 }, (_, i) => ({ ...skill, name: `s${i}` })),
    ),
  ).toThrow();
  expect(() =>
    parseHostedSkills([
      ...Array.from({ length: 5 }, (_, i) => ({
        ...skill,
        name: `large-${i}`,
        body: 'x'.repeat(512 * 1024),
      })),
    ]),
  ).toThrow();
  const catalog = new HostedSkillCatalog([skill]);
  for (const args of [
    {},
    [],
    { skill: 'unknown' },
    { skill: 'code-review', args: '--post' },
    { skill: 'code-review', model: 'fast' },
  ]) {
    expect(catalog.validationError(args)).toBeTypeOf('string');
    expect(() => catalog.response(args)).toThrow();
  }
  expect(
    new HostedSkillCatalog([{ ...skill, base_directory: undefined }]).response({
      skill: skill.name,
    }),
  ).toContain('Session working directory: .\n');
});

// 【補足】readHostedSkills() は永続ストアの参照（ref）から読み込む前後で、リソース種別（kind）・
// バイト長・SHA-256 ダイジェスト・UTF-8 としての妥当性をすべて照合する。どれか 1 つでも
// 食い違えば改ざん/取り違えとして拒否する。参照が無い（undefined）なら空カタログを返す。
it('verifies the original durable bytes, kind, digest and UTF-8 before loading', async () => {
  const bytes = Buffer.from(JSON.stringify([skill]));
  const ref = {
    resourceId: 'published-skills',
    kind: 'managed-agent-skills',
    schemaVersion: 1,
    byteLength: bytes.length,
    digest: createHash('sha256').update(bytes).digest('hex'),
  };
  const read = vi.fn(async () => bytes);
  expect(await readHostedSkills(ref, { read })).toEqual([skill]);
  await expect(
    readHostedSkills({ ...ref, kind: 'managed-agent-instructions' }, { read }),
  ).rejects.toThrow();
  await expect(
    readHostedSkills({ ...ref, byteLength: ref.byteLength + 1 }, { read }),
  ).rejects.toThrow();
  await expect(
    readHostedSkills({ ...ref, digest: '0'.repeat(64) }, { read }),
  ).rejects.toThrow();
  const invalid = Buffer.from([0xff]);
  await expect(
    readHostedSkills(
      {
        ...ref,
        byteLength: invalid.length,
        digest: createHash('sha256').update(invalid).digest('hex'),
      },
      { read: async () => invalid },
    ),
  ).rejects.toThrow();
  expect(await readHostedSkills(undefined, { read })).toEqual([]);
});

// 【補足】呼び出し可能範囲の区別。
// - model_invocable: false（手動専用）: モデル向け指示文・関数宣言に出さないが、ユーザーの `/manual` は有効
// - user_invocable: false（ユーザーから隠す）: `/model-only` は無視するが、モデルからは呼べる
// validationError() の第 2 引数（'model' / 'user'）で呼び出し元を指定して判定する。
it('keeps manual-only Skills user-invocable and user-hidden Skills model-invocable', () => {
  const catalog = new HostedSkillCatalog([
    { ...skill, name: 'manual', model_invocable: false },
    { ...skill, name: 'model-only', user_invocable: false },
  ]);
  expect(catalog.instructions()).not.toContain('<name>\nmanual\n</name>');
  expect(catalog.declaration()?.parametersJsonSchema).toMatchObject({
    properties: { skill: { enum: ['model-only'] } },
  });
  expect(catalog.invocations('/manual inspect')).toEqual(['manual']);
  expect(catalog.invocations('/model-only inspect')).toEqual([]);
  expect(catalog.validationError({ skill: 'manual' }, 'model')).toContain(
    'only',
  );
  expect(catalog.validationError({ skill: 'manual' }, 'user')).toBeUndefined();
  expect(catalog.validationError({ skill: 'model-only' }, 'user')).toContain(
    'not user-invocable',
  );
  expect(
    catalog.validationError({ skill: 'model-only' }, 'model'),
  ).toBeUndefined();
  expect(catalog.response({ skill: 'manual' })).toContain(skill.body);
});

// 【補足】上限ぎりぎりでも正常なケースが通ることの確認（上限を厳しくしすぎる回帰を防ぐ）。
// 42 件・うち 1 件は約 400KB の本文を持つカタログを受け入れ、本文をそのまま返せること。
// 【推測】42 件は実運用で想定される完全な Skill セットの規模に合わせた値。
it('accepts the complete 42-Skill catalog with a bounded large body', () => {
  const skills = Array.from({ length: 42 }, (_, i) => ({
    ...skill,
    name: `s${i}`,
    body: i === 0 ? 'x'.repeat(404465) : 'instruction',
  }));
  expect(parseHostedSkills(skills)).toHaveLength(42);
  expect(new HostedSkillCatalog(skills).response({ skill: 's0' })).toContain(
    skills[0]!.body,
  );
});
