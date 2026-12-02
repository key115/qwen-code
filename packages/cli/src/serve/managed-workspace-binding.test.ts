/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-workspace-binding.ts（ワークスペースバインディング契約 W0a の
// TypeScript 側実装。Java 側は packages/managed-agent-server の managedworkspace パッケージ）の契約テスト。
// 共有フィクスチャ contracts/managed-workspace-binding-v1.fixtures.json と JSON Schema を使い、
//   - 作業ディレクトリ相対パスの正規化（normalizeWorkspaceRelativePath）
//   - バインディングのバイト列エンコード（encodeManagedContextBinding）とダイジェスト計算
//     （computeManagedContextDigest。managed-context-envelope.ts などから使われる）
//   - 文字（コードポイント）単位でどれを受理/拒否するかの網羅的なプローブ
// が Java 側とバイト単位で一致することを検証する。加えて、getter 経由の値すり替え（TOCTOU）や
// 文字列以外の型の混入など、防御的な入力検証も確認する。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Ajv exposes draft 2020-12 through this documented entry point.
// Ajv は JSON Schema draft 2020-12 をこの文書化されたエントリーポイントから公開している。
// eslint-disable-next-line import/no-internal-modules
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  CONTEXT_BINDING_DOMAIN_TAG,
  InvalidWorkspaceRelativePathError,
  computeManagedContextDigest,
  encodeManagedContextBinding,
  normalizeWorkspaceRelativePath,
  type ManagedContextBinding,
} from './managed-workspace-binding.js';

// 【補足】フィクスチャの型定義。PathCase は「入力パス → 正規化後の相対パス、または invalid_cwd エラー」、
// BindingCase は「バインディング → エンコード結果の 16 進とダイジェスト、または invalid_binding エラー」。
// `|` はユニオン型（どちらか一方の形を取る）で、'cwdRelative' in ... のような in 演算子で絞り込む。
interface PathCase {
  readonly id: string;
  readonly input: string;
  readonly expected:
    | { readonly cwdRelative: string }
    | { readonly error: 'invalid_cwd' };
}

interface BindingCase {
  readonly id: string;
  readonly binding: ManagedContextBinding;
  readonly expected:
    | { readonly encodedHex: string; readonly contextDigest: string }
    | { readonly error: 'invalid_binding' };
}

/** Inclusive code point ranges, ascending and disjoint. （両端を含むコードポイント範囲の列。昇順かつ互いに重ならない） */
type CodePointRanges = ReadonlyArray<readonly [number, number]>;

// 【補足】プローブケース: テンプレート内の {c} を各コードポイントで置き換えた値を、パス正規化または
// バインディングの特定フィールドに入れて、受理される文字集合が accepted と完全一致するかを調べる。
// `A & (B | C)` は交差型とユニオン型の組み合わせで、kind によって field の有無が決まる（判別共用体）。
type ProbeCase = {
  readonly id: string;
  /** `{c}` marks where each probed code point goes. （`{c}` は各プローブ対象コードポイントを差し込む位置を示す） */
  readonly template: string;
  readonly accepted: CodePointRanges;
} & (
  | { readonly kind: 'path' }
  | { readonly kind: 'binding'; readonly field: keyof ManagedContextBinding }
);

interface FixtureSuite {
  readonly contractVersion: 1;
  readonly digest: {
    readonly algorithm: string;
    readonly prefix: string;
    readonly domainTag: string;
    readonly fieldOrder: readonly string[];
  };
  readonly paths: readonly PathCase[];
  readonly bindings: readonly BindingCase[];
  readonly probes: {
    readonly codePoints: CodePointRanges;
    readonly binding: ManagedContextBinding;
    readonly cases: readonly ProbeCase[];
  };
}

const contractDirectory = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'contracts',
);
const fixtures = JSON.parse(
  fs.readFileSync(
    path.join(contractDirectory, 'managed-workspace-binding-v1.fixtures.json'),
    'utf8',
  ),
) as FixtureSuite;
const schema = JSON.parse(
  fs.readFileSync(
    path.join(contractDirectory, 'managed-workspace-binding-v1.schema.json'),
    'utf8',
  ),
) as Record<string, unknown>;

// 【補足】'root' ケースを基準の正しいバインディングとして取り出し、以降の改変テストの元にする。
// probedCodePoints はプローブ対象の全コードポイントを展開した配列。
const rootCase = fixtures.bindings.find((fixture) => fixture.id === 'root');
if (!rootCase || !('contextDigest' in rootCase.expected)) {
  throw new Error('The root fixture must define a valid binding.');
}
const rootBinding = rootCase.binding;
const rootDigest = rootCase.expected.contextDigest;
const probedCodePoints = expandRanges(fixtures.probes.codePoints);

// 【補足】範囲の列を個々のコードポイントの配列に展開する。範囲が昇順・非重複でなければフィクスチャの
// 誤りとして例外を投げる。`codePoints.at(-1)` は配列の末尾要素（Java の list.get(size-1) 相当）。
function expandRanges(ranges: CodePointRanges): number[] {
  const codePoints: number[] = [];
  for (const [low, high] of ranges) {
    if (low > high || low <= (codePoints.at(-1) ?? -1)) {
      throw new Error('Probe ranges must be ascending and disjoint.');
    }
    for (let codePoint = low; codePoint <= high; codePoint++) {
      codePoints.push(codePoint);
    }
  }
  return codePoints;
}

// 【補足】1 つの値を試し、'accepted'（そのまま受理）/'rejected'（契約どおりのエラーで拒否）/
// 'changed'（パス正規化で値が変わった）のどれかを返す。想定外の例外はそのまま投げてテストを失敗させる。
function probeOutcome(
  probe: ProbeCase,
  value: string,
): 'accepted' | 'rejected' | 'changed' {
  try {
    if (probe.kind === 'path') {
      // Probe templates keep every accepted value in normal form.
      // プローブのテンプレートは、受理される値がすべて正規形のままになるように作られている。
      return normalizeWorkspaceRelativePath(value) === value
        ? 'accepted'
        : 'changed';
    }
    computeManagedContextDigest({
      ...fixtures.probes.binding,
      [probe.field]: value,
    });
    return 'accepted';
  } catch (error) {
    const rejection =
      probe.kind === 'path'
        ? error instanceof InvalidWorkspaceRelativePathError
        : error instanceof Error &&
          error.message === 'Managed context binding is invalid.';
    if (rejection) {
      return 'rejected';
    }
    throw error;
  }
}

describe('Managed Workspace binding contract', () => {
  // 【補足】フィクスチャ自体が共有スキーマに適合していること（フィクスチャの破損検出）。
  it('validates the shared fixtures against the shared schema', () => {
    const validate = new Ajv2020({ strict: true }).compile(schema);

    expect(validate(fixtures)).toBe(true);
    expect(validate.errors).toBeNull();
  });

  // 【補足】ダイジェストの構成（アルゴリズム・接頭辞・ドメインタグ・フィールド順）を固定する。
  // フィールド順が変わるとエンコード結果が変わり、Java 側と一致しなくなる。
  it('pins the digest construction', () => {
    expect(fixtures.digest).toEqual({
      algorithm: 'sha256',
      prefix: 'sha256:',
      domainTag: CONTEXT_BINDING_DOMAIN_TAG,
      fieldOrder: [
        'tenantId',
        'workspaceId',
        'workspaceGeneration',
        'storageId',
        'cwdRelative',
        'contextConfigRef',
        'contextRevision',
      ],
    });
  });

  // 【補足】全ケースの id が重複していないこと（テスト名の衝突や取り違えを防ぐ）。
  it('uses each case id once', () => {
    const ids = [
      ...fixtures.paths,
      ...fixtures.bindings,
      ...fixtures.probes.cases,
    ].map((fixture) => fixture.id);

    expect(new Set(ids).size).toBe(ids.length);
  });

  // 【補足】各パスケースで、正規化結果が期待値と一致するか、不正なら InvalidWorkspaceRelativePathError を投げるか。
  it.each(fixtures.paths)('normalizes the $id path case', (fixture) => {
    if ('cwdRelative' in fixture.expected) {
      expect(normalizeWorkspaceRelativePath(fixture.input)).toBe(
        fixture.expected.cwdRelative,
      );
    } else {
      expect(() => normalizeWorkspaceRelativePath(fixture.input)).toThrow(
        InvalidWorkspaceRelativePathError,
      );
    }
  });

  // 【補足】各バインディングケースで、エンコードのバイト列（16 進）とダイジェストが期待値と完全一致するか、
  // 不正なら契約どおりのエラーメッセージで失敗するか。
  it.each(fixtures.bindings)('encodes the $id binding case', (fixture) => {
    if ('contextDigest' in fixture.expected) {
      expect(encodeManagedContextBinding(fixture.binding).toString('hex')).toBe(
        fixture.expected.encodedHex,
      );
      expect(computeManagedContextDigest(fixture.binding)).toBe(
        fixture.expected.contextDigest,
      );
    } else {
      expect(() => computeManagedContextDigest(fixture.binding)).toThrow(
        'Managed context binding is invalid.',
      );
    }
  });

  // 【補足】全プローブ対象コードポイントについて結果を調べ、期待と異なるものを mismatches に集めて
  // まとめて比較する（失敗時にどの文字が問題か一覧で分かる）。また accepted に、プローブ範囲外の
  // コードポイントが含まれていないこと（検証漏れが無いこと）も確認する。
  it.each(fixtures.probes.cases)(
    'accepts exactly the listed code points in the $id probe',
    (probe) => {
      const accepted = new Set(expandRanges(probe.accepted));
      const probed = new Set(probedCodePoints);
      const mismatches: string[] = [];
      for (const codePoint of probedCodePoints) {
        const value = probe.template
          .split('{c}')
          .join(String.fromCodePoint(codePoint));
        const outcome = probeOutcome(probe, value);
        if (outcome !== (accepted.has(codePoint) ? 'accepted' : 'rejected')) {
          mismatches.push(`U+${codePoint.toString(16)} ${outcome}`);
        }
      }

      expect(mismatches).toEqual([]);
      expect(
        [...accepted].filter((codePoint) => !probed.has(codePoint)),
      ).toEqual([]);
    },
  );

  // 【補足】TOCTOU（検査時と使用時の値の食い違い）対策の検証。Object.defineProperty で getter を定義し、
  // 1 回目は正しい値、2 回目以降は '/etc/../x' を返すようにする。各フィールドが 1 回しか読まれず、
  // 検査済みの値がそのままエンコードされる（ダイジェストが root と一致する）ことを確認する。
  it.each([
    'tenantId',
    'workspaceId',
    'workspaceGeneration',
    'storageId',
    'cwdRelative',
    'contextConfigRef',
    'contextRevision',
  ] as const)('reads %s once, so the checked value is encoded', (field) => {
    let reads = 0;
    const binding = { ...rootBinding };
    Object.defineProperty(binding, field, {
      enumerable: true,
      get: () => {
        reads++;
        return reads === 1 ? rootBinding[field] : '/etc/../x';
      },
    });

    expect(computeManagedContextDigest(binding)).toBe(rootDigest);
    expect(reads).toBe(1);
  });

  // 【補足】不正パスのエラーはコード invalid_cwd を持ち、メッセージに入力値（機密かもしれない）を含めないこと。
  it('reports invalid_cwd without echoing the input', () => {
    let error: unknown;
    try {
      normalizeWorkspaceRelativePath('secret/../x');
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(InvalidWorkspaceRelativePathError);
    expect((error as InvalidWorkspaceRelativePathError).code).toBe(
      'invalid_cwd',
    );
    expect((error as Error).name).toBe('InvalidWorkspaceRelativePathError');
    expect((error as Error).message).not.toContain('secret');
  });

  it.each([
    'tenantId',
    'workspaceId',
    'workspaceGeneration',
    'storageId',
    'cwdRelative',
    'contextConfigRef',
    'contextRevision',
  ] as const)('rejects a missing %s', (field) => {
    // 【補足】各必須フィールドを undefined にするとバインディングとして不正と判定されること。
    const binding = {
      ...rootBinding,
      [field]: undefined,
    } as unknown as ManagedContextBinding;

    expect(() => computeManagedContextDigest(binding)).toThrow(
      'Managed context binding is invalid.',
    );
  });

  it.each([
    'tenantId',
    'workspaceId',
    'workspaceGeneration',
    'storageId',
    'cwdRelative',
    'contextConfigRef',
    'contextRevision',
  ] as const)('rejects a %s that is not a string primitive', (field) => {
    // An array, a String object and a number all coerce to valid text, so
    // only a type check keeps them out of the encoded bytes.
    // 配列、String オブジェクト、数値はいずれも有効なテキストに型変換（coerce）されてしまうため、
    // エンコードされるバイト列からそれらを締め出せるのは型チェックだけである。
    // 【補足】`Object('x')` はプリミティブ文字列をラップした String オブジェクト（Java の new String() に近い）。
    for (const value of [
      [rootBinding[field]],
      Object(rootBinding[field]),
      Number(rootBinding[field]) || 7,
    ]) {
      expect(() =>
        computeManagedContextDigest({
          ...rootBinding,
          [field]: value,
        } as unknown as ManagedContextBinding),
      ).toThrow('Managed context binding is invalid.');
    }
  });

  it('rejects a binding that is not an object', () => {
    // A function that carries every field is not a binding object either.
    // すべてのフィールドを持っている関数も、バインディングのオブジェクトではない。
    const callable = Object.assign(() => undefined, rootBinding);
    for (const value of [undefined, null, 'tenant-a', 7, callable]) {
      expect(() =>
        computeManagedContextDigest(value as unknown as ManagedContextBinding),
      ).toThrow('Managed context binding is invalid.');
    }
  });

  // 【補足】パス正規化も、プリミティブ文字列以外（undefined・null・配列・String オブジェクト・数値）を拒否する。
  it('rejects a path that is not a string primitive', () => {
    for (const value of [undefined, null, ['a'], Object('a'), 7]) {
      expect(() =>
        normalizeWorkspaceRelativePath(value as unknown as string),
      ).toThrow(InvalidWorkspaceRelativePathError);
    }
  });
});
