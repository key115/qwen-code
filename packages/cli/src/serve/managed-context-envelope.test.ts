/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-context-envelope.ts（Broker と Runtime ワーカーの間でやり取りする
// boot / ready / attestation / context installation の各文書を厳密に検証・生成する、managed-context/1 契約の
// TypeScript 側実装）の適合性テスト。
// 検証の柱は 2 つの「共有ファイル」:
// - contracts/managed-context-v1.schema.json: 文書の形を定める JSON Schema（draft 2020-12）
// - contracts/managed-context-v1.fixtures.json: 入力と期待結果の組（Java 側 packages/managed-agent-server の
//   適合性テストも同じものを使い、TS と Java の実装が同じ判定をすることを保証する）
// テストは「フィクスチャが schema に合うか」「実装がフィクスチャどおりに答えるか」「schema と実装の判定が
// ずれるのは schema で表現できない規則の場合だけか」を確認し、さらに一度だけ読む・トークンを漏らさない・
// 同時実行時の再確認など、フィクスチャでは表せない実装上の性質を個別に検証する。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Ajv exposes draft 2020-12 through this documented entry point.
// Ajv は JSON Schema draft 2020-12 をこの文書化されたエントリーポイントで公開している。
// 【補足】Ajv は JSON Schema の検証ライブラリ（Java の networknt json-schema-validator 等に相当）。
// eslint-disable-next-line import/no-internal-modules
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  MANAGED_CONTEXT_BOOT_VERSION,
  MANAGED_CONTEXT_PROTOCOL,
  MANAGED_CONTEXT_READY_VERSION,
  MANAGED_CONTEXT_ROUTES,
  ManagedContextInstallations,
  checkManagedContextAttestation,
  createManagedContextAttestationResponse,
  createManagedContextReady,
  isManagedContextReady,
  parseManagedContextBoot,
  type ManagedContextAttestationResponse,
  type ManagedContextBoot,
  type ManagedContextOutcome,
  type ManagedContextReady,
  type ManagedContextReceipt,
} from './managed-context-envelope.js';
import { createHash } from 'node:crypto';
import {
  MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
  MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
} from './managed-extension-profile.js';
import {
  CONTEXT_BINDING_DOMAIN_TAG,
  computeManagedContextDigest,
  type ManagedContextBinding,
} from './managed-workspace-binding.js';

// 【補足】フィクスチャファイルの型定義。installationSequences は「同じ ManagedContextInstallations に順に
// 要求を送ったときの期待応答」の列で、冪等性や競合の振る舞いを順序込みで固定する。
interface InstallationStep {
  readonly request: unknown;
  readonly expected: ManagedContextOutcome<ManagedContextReceipt>;
}

interface FixtureSuite {
  readonly contractVersion: 1;
  readonly managedContext: string;
  readonly bootVersion: number;
  readonly readyVersion: number;
  readonly routes: readonly unknown[];
  readonly errors: ReadonlyArray<{
    readonly status: number;
    readonly code: string | null;
    readonly classification: string;
  }>;
  readonly boot: ManagedContextBoot;
  readonly ready: ManagedContextReady;
  readonly attestationResponse: ManagedContextAttestationResponse;
  readonly bootCases: ReadonlyArray<{
    readonly id: string;
    readonly boot: unknown;
    readonly valid: boolean;
  }>;
  readonly readyCases: ReadonlyArray<{
    readonly id: string;
    readonly ready: unknown;
    readonly valid: boolean;
  }>;
  readonly attestationCases: ReadonlyArray<{
    readonly id: string;
    readonly body: unknown;
    readonly expected: ManagedContextOutcome<ManagedContextAttestationResponse>;
  }>;
  readonly installationSequences: ReadonlyArray<{
    readonly id: string;
    readonly steps: readonly InstallationStep[];
  }>;
}

interface SchemaDefinition {
  readonly required: readonly string[];
  readonly properties: Record<string, unknown>;
  readonly additionalProperties: unknown;
}

// 【補足】よく使う期待値: 形式不正（400）とコンテキスト競合（409）。
const INVALID_BOOT_MESSAGE = 'Managed context boot document is invalid.';
const INVALID = {
  status: 400,
  code: 'managed_runtime_attestation_invalid',
} as const;
const CONTEXT_CONFLICT = {
  status: 409,
  code: 'managed_context_conflict',
} as const;
// 【補足】「閉じた（追加プロパティ不可で、全プロパティ必須の）」レコード定義の一覧。
const CLOSED_DEFINITIONS = [
  'bootV2',
  'readyV2',
  'attestationRequestV3',
  'attestationResponseV3',
  'installationRequest',
  'binding',
  'receipt',
] as const;
/**
 * Fixture cases that the schema accepts although the contract refuses them,
 * listed by their base case. JSON Schema cannot state UTF-8 byte or UTF-16
 * unit limits, a digest over the binding, or a comparison with the boot
 * document. The 2^63-1 bound and the normal form of a directory are left to
 * the fixtures because patterns could state them only unreadably.
 *
 * 日本語
 * schema は受け入れるが契約（実装）は拒否するフィクスチャケースを、元になるケース名で列挙したもの。
 * JSON Schema では UTF-8 のバイト数や UTF-16 の単位数の上限、バインディングに対するダイジェスト、
 * boot 文書との比較を表現できない。2^63-1 の上限やディレクトリの正規形は正規表現で書けなくはないが
 * 読めたものではなくなるので、フィクスチャに任せている。
 * 【補足】ここに無いケースで schema と実装の判定がずれたら、どちらかの不具合としてテストが失敗する。
 */
const BEYOND_SCHEMA = {
  boot: [
    'astral-mount-root-over-4096-bytes',
    'generation-over-int64',
    'two-byte-mount-root-over-4096-bytes',
  ],
  ready: [
    'incarnation-other-case',
    'instance-other-case',
    'lease-other-case',
    'other-epoch',
    'other-incarnation',
    'other-instance',
    'other-lease',
  ],
  attestation: [
    'astral-mount-root-over-4096-bytes',
    'generation-over-int64',
    'two-byte-mount-root-over-4096-bytes',
  ],
  installation: [
    'after-a-digest-refusal-keeps-the-operation#1',
    'after-a-digest-refusal-keeps-the-session#1',
    'after-a-digest-refusal-replays-the-receipt#1',
    'astral-session-over-512-units',
    'binding-directory-dot-segment',
    'binding-directory-parent-inside',
    'binding-empty-segment',
    'binding-generation-over-int64',
    'binding-not-normalized',
    'binding-parent-segment',
    'binding-revision-over-int64',
    'binding-trailing-slash',
    'checks-the-digest-before-an-operation-reused-by-another-session#1',
    'checks-the-digest-before-the-workspace',
    'digest-of-another-binding',
    'keeps-no-session-after-a-digest-refusal#0',
    'keeps-no-state-after-a-binding-rule-refusal#0',
    'keeps-no-state-after-a-digest-refusal#0',
    'keeps-no-state-after-a-digest-refusal-for-another-session#0',
  ],
};
/** The keywords of a closed record definition, and no others. （閉じたレコード定義が持つキーワード。これ以外は持たない） */
const CLOSED_KEYWORDS = [
  'additionalProperties',
  'properties',
  'required',
  'type',
];

// 【補足】共有の schema とフィクスチャを読み込み、Ajv（strict モード: 未知のキーワード等をエラーにする）で
// schema をコンパイルする。validateSuite はフィクスチャファイル全体の検証関数。
const contractDirectory = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'contracts',
);
const fixtures = JSON.parse(
  fs.readFileSync(
    path.join(contractDirectory, 'managed-context-v1.fixtures.json'),
    'utf8',
  ),
) as FixtureSuite;
const schema = JSON.parse(
  fs.readFileSync(
    path.join(contractDirectory, 'managed-context-v1.schema.json'),
    'utf8',
  ),
) as {
  readonly $id: string;
  readonly $defs: Record<string, SchemaDefinition>;
};
const ajv = new Ajv2020({ strict: true });
const validateSuite = ajv.compile(schema);

// 【補足】schema 内の個別の定義（$defs/<name>）で値を検証するヘルパー。
function schemaAccepts(definition: string, value: unknown): boolean {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${definition}`);
  if (!validate) {
    throw new Error(`The schema has no ${definition} definition.`);
  }
  return validate(value) as boolean;
}

// 【補足】テストで共通に使う値: 正常な boot 文書、ready の URL のポート、最初に成功する設置要求。
// フィクスチャ側の前提が崩れていたらモジュール読み込み時点で例外にする。
const boot = fixtures.boot;
const readyPort = Number(new URL(fixtures.ready.url).port);
const firstInstallation = fixtures.installationSequences.find(
  (sequence) => sequence.id === 'installs-a-context',
)?.steps[0];
if (!firstInstallation || firstInstallation.expected.status !== 200) {
  throw new Error('The installs-a-context fixture must install a context.');
}
const installationRequest = firstInstallation.request as Record<
  string,
  unknown
> & { readonly binding: Record<string, unknown> };
/** The fixtures leave out step 6, which a real directory answers. （フィクスチャは手順 6 を省いている。そこは実際のディレクトリが答える部分） */
// 【補足】install() の第 2 引数は「バインディングのディレクトリが実在するか」の検証関数。ここでは常に成功とする。
const anyDirectory = async () => true;

function sortedKeys(value: object): string[] {
  return Object.keys(value).sort();
}

/**
 * The W0a digest over a binding's seven fields as given, checking no rule;
 * undefined where a naive encoder has no single answer.
 *
 * 日本語
 * バインディングの 7 項目を、規則を一切確認せずそのまま使って計算した W0a ダイジェスト。
 * 素朴なエンコーダーでは答えが 1 つに決まらない場合（文字列でも数値でもない、孤立サロゲートを含む）は undefined。
 * 【補足】計算方法: ドメインタグ + 7 項目を、それぞれ「4 バイトのビッグエンディアン長 + UTF-8 バイト列」として
 * 順に SHA-256 へ投入する（長さ前置きにより、項目の区切りを曖昧にしない）。
 */
function rawDigest(binding: Record<string, unknown>): string | undefined {
  const hash = createHash('sha256');
  for (const item of [
    CONTEXT_BINDING_DOMAIN_TAG,
    binding['tenantId'],
    binding['workspaceId'],
    binding['workspaceGeneration'],
    binding['storageId'],
    binding['cwdRelative'],
    binding['contextConfigRef'],
    binding['contextRevision'],
  ]) {
    const text = typeof item === 'number' ? String(item) : item;
    if (typeof text !== 'string' || /[\ud800-\udfff]/u.test(text)) {
      return undefined;
    }
    const bytes = Buffer.from(text, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hash.update(length).update(bytes);
  }
  return `sha256:${hash.digest('hex')}`;
}

/**
 * The case an order case derives from: the malformed step of an
 * after-an-installation sequence, or an other-identity or other-workspace
 * variant. Every field in which it differs from its base case is itself
 * valid, so the schema judges both alike.
 *
 * 日本語
 * 順序系のケースが派生元とするケース名を返す: after-an-installation 系列の不正な手順、あるいは
 * other-identity / other-workspace の変種。派生元と異なる項目はそれ自体は妥当なので、schema は両者を同じに判定する。
 */
function baseCase(id: string): string {
  return id.replace(
    /-(?:after-an-installation#1|with-other-(?:identity|workspace))$/,
    '',
  );
}

// 【補足】schema の定義が要求するキーをソートして返す。
function requiredKeys(definition: string): string[] {
  return [...schema.$defs[definition].required].sort();
}

/** A copy of `value` whose `field` reads `first` once, then `later`. （`field` を 1 回目に読むと `first`、2 回目以降は `later` を返す `value` のコピー） */
// 【補足】getter で「読むたびに値が変わる」オブジェクトを作る。実装が検証時と使用時で同じ項目を 2 回読むと、
// 検証済みの値と違う値を使ってしまう（TOCTOU: 確認と使用の間のすり替え）ので、その防止を検査するための道具。
function withChangingField(
  value: Record<string, unknown>,
  field: string,
  first: unknown,
  later: unknown,
): { readonly value: Record<string, unknown>; reads(): number } {
  let reads = 0;
  const copy = { ...value };
  Object.defineProperty(copy, field, {
    enumerable: true,
    get: () => {
      reads++;
      return reads === 1 ? first : later;
    },
  });
  return { value: copy, reads: () => reads };
}

// 【補足】前半: schema とフィクスチャ自体の整合性。後半: 実装（parse / create / check / install）の振る舞い。
describe('Managed context envelope contract', () => {
  // 【補足】フィクスチャファイル全体が schema に適合すること。
  it('validates the shared fixtures against the shared schema', () => {
    expect(validateSuite(fixtures)).toBe(true);
    expect(validateSuite.errors).toBeNull();
  });

  // 【補足】各レコード定義が「additionalProperties: false で、properties と required が一致」していること。
  // 未知のキーを受け入れる穴が schema に無いことを保証する。
  it('closes every record definition of the schema', () => {
    const actual = CLOSED_DEFINITIONS.map((name) => ({
      name,
      keywords: sortedKeys(schema.$defs[name]),
      additionalProperties: schema.$defs[name].additionalProperties,
      properties: sortedKeys(schema.$defs[name].properties),
    }));
    const expected = CLOSED_DEFINITIONS.map((name) => ({
      name,
      keywords: CLOSED_KEYWORDS,
      additionalProperties: false,
      properties: requiredKeys(name),
    }));

    expect(actual).toStrictEqual(expected);
  });

  // 【補足】全フィクスチャについて schema の判定と契約（期待結果）の判定を比べ、ずれるのは BEYOND_SCHEMA に
  // 列挙したケースだけで、しかも「契約は拒否・schema は受理」の向きだけであることを確認する。
  it('agrees with the schema except where the schema cannot state a rule', () => {
    const disagreements = {
      boot: new Set<string>(),
      ready: new Set<string>(),
      attestation: new Set<string>(),
      installation: new Set<string>(),
    };
    // Every disagreement must be a case the contract refuses and the schema
    // accepts; the reverse would put the schema in the wrong.
    // どの不一致も「契約は拒否し schema は受理する」ケースでなければならない。逆向きなら schema の方が間違っている。
    const acceptedButSchemaInvalid: string[] = [];
    const compare = (
      list: keyof typeof disagreements,
      id: string,
      schemaValid: boolean,
      contractValid: boolean,
    ) => {
      if (schemaValid !== contractValid) {
        disagreements[list].add(baseCase(id));
        if (contractValid) {
          acceptedButSchemaInvalid.push(`${list} ${id}`);
        }
      }
    };
    for (const fixture of fixtures.bootCases) {
      compare(
        'boot',
        fixture.id,
        schemaAccepts('bootV2', fixture.boot),
        fixture.valid,
      );
    }
    for (const fixture of fixtures.readyCases) {
      compare(
        'ready',
        fixture.id,
        schemaAccepts('readyV2', fixture.ready),
        fixture.valid,
      );
    }
    for (const fixture of fixtures.attestationCases) {
      compare(
        'attestation',
        fixture.id,
        schemaAccepts('attestationRequestV3', fixture.body),
        fixture.expected.status !== 400,
      );
    }
    for (const sequence of fixtures.installationSequences) {
      sequence.steps.forEach((step, index) => {
        compare(
          'installation',
          sequence.steps.length > 1 ? `${sequence.id}#${index}` : sequence.id,
          schemaAccepts('installationRequest', step.request),
          step.expected.status !== 400,
        );
      });
    }

    expect(acceptedButSchemaInvalid).toEqual([]);
    expect({
      boot: [...disagreements.boot].sort(),
      ready: [...disagreements.ready].sort(),
      attestation: [...disagreements.attestation].sort(),
      installation: [...disagreements.installation].sort(),
    }).toEqual(BEYOND_SCHEMA);
  });

  // 【補足】フィクスチャのプロトコル名・バージョン・ルート定義が実装の定数と一致すること。
  it('pins the protocol token, versions and routes', () => {
    expect(fixtures.contractVersion).toBe(1);
    expect(fixtures.managedContext).toBe(MANAGED_CONTEXT_PROTOCOL);
    expect(fixtures.bootVersion).toBe(MANAGED_CONTEXT_BOOT_VERSION);
    expect(fixtures.readyVersion).toBe(MANAGED_CONTEXT_READY_VERSION);
    expect(fixtures.routes).toStrictEqual(MANAGED_CONTEXT_ROUTES);
  });

  // 【補足】フィクスチャのケース ID に重複が無いこと（BEYOND_SCHEMA の照合などが ID 前提のため）。
  it('uses each case id once in each list', () => {
    for (const list of [
      fixtures.bootCases,
      fixtures.readyCases,
      fixtures.attestationCases,
      fixtures.installationSequences,
    ]) {
      const ids = list.map((fixture) => fixture.id);

      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  // 【補足】it.each の `$id` はフィクスチャオブジェクトの id プロパティをテスト名に埋め込む書式。
  // 妥当なケースは同じ内容で返り、不正なケースは決まったメッセージで例外になる。
  it.each(fixtures.bootCases)('parses the $id boot case', (fixture) => {
    if (fixture.valid) {
      expect(parseManagedContextBoot(fixture.boot)).toStrictEqual(fixture.boot);
    } else {
      expect(() => parseManagedContextBoot(fixture.boot)).toThrow(
        INVALID_BOOT_MESSAGE,
      );
    }
  });

  // 【補足】ready 文書の生成結果がフィクスチャと完全一致し、凍結（Object.freeze）されていること。
  it('builds the shared ready record', () => {
    const ready = createManagedContextReady(boot, readyPort);

    expect(ready).toStrictEqual(fixtures.ready);
    expect(Object.isFrozen(ready)).toBe(true);
  });

  // 【補足】ポート番号の境界値（1 と 65535）でも ready を生成・受理できること。
  it.each([1, 65535])(
    'builds and accepts a ready record for port %s',
    (port) => {
      const ready = createManagedContextReady(boot, port);

      expect(ready.url).toBe(`http://127.0.0.1:${port}`);
      expect(isManagedContextReady(ready, boot)).toBe(true);
    },
  );

  it.each(fixtures.readyCases)('checks the $id ready case', (fixture) => {
    expect(isManagedContextReady(fixture.ready, boot)).toBe(fixture.valid);
  });

  // 【補足】attestation（身元確認）の応答生成と、正常な要求への 200 応答が一致・凍結されていること。
  it('builds the shared attestation response', () => {
    const response = createManagedContextAttestationResponse(boot);
    const outcome = checkManagedContextAttestation(
      fixtures.attestationCases[0].body,
      boot,
    );

    expect(response).toStrictEqual(fixtures.attestationResponse);
    expect(Object.isFrozen(response)).toBe(true);
    expect(outcome.status).toBe(200);
    expect(Object.isFrozen((outcome as { body: object }).body)).toBe(true);
  });

  // 【補足】拡張機能の設定（managedExtensions: linux-cgroup / developer-process-group）付きの boot に対し、
  // attestation が設定を完全一致で確認すること: 欠けている・未知のキーがある → 400、値が違う → 409（身元の競合）、
  // 設定の無い boot に設定付きの要求 → 400。
  it.each([
    {
      capabilityDigest: MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
      managedExtensions: {
        enabled: true,
        mode: 'linux-cgroup',
        cacheDirectory: '/private/extension-cache',
        cgroupRoot: '/sys/fs/cgroup/qwen',
      },
    },
    {
      capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
      managedExtensions: {
        enabled: true,
        mode: 'developer-process-group',
        cacheDirectory: '/private/extension-cache',
      },
    },
  ])(
    'attests the exact extension boot configuration $managedExtensions.mode',
    (profile) => {
      const configured = parseManagedContextBoot({ ...boot, ...profile });
      // Java ManagedContextProtocol derives both bodies by removing these boot fields.
      // Java 側の ManagedContextProtocol は、boot からこれらの項目を取り除いて両方の本文を導出する。
      // 【補足】`type: _type` は分割代入で取り出して捨てる書き方（残り `...responseFields` が目的）。
      const {
        type: _type,
        version: _version,
        token: _token,
        ...responseFields
      } = configured;
      const {
        runtimeInstanceId: _runtimeInstanceId,
        runtimeIncarnation: _runtimeIncarnation,
        leaseId: _leaseId,
        epoch: _epoch,
        ...requestFields
      } = responseFields;
      const request = { ...requestFields, protocolVersion: 3 };
      expect(checkManagedContextAttestation(request, configured)).toStrictEqual(
        {
          status: 200,
          body: { ...responseFields, protocolVersion: 3 },
        },
      );
      expect(createManagedContextAttestationResponse(configured)).toStrictEqual(
        {
          ...responseFields,
          protocolVersion: 3,
        },
      );
      const { managedExtensions: _extensions, ...missing } = request;
      expect(checkManagedContextAttestation(missing, configured)).toStrictEqual(
        INVALID,
      );
      expect(
        checkManagedContextAttestation(
          {
            ...request,
            managedExtensions: { ...profile.managedExtensions, unknown: true },
          },
          configured,
        ),
      ).toStrictEqual(INVALID);
      expect(
        checkManagedContextAttestation(
          {
            ...request,
            managedExtensions: {
              ...profile.managedExtensions,
              cacheDirectory: '/another/cache',
            },
          },
          configured,
        ),
      ).toStrictEqual({
        status: 409,
        code: 'managed_runtime_identity_conflict',
      });
      expect(
        checkManagedContextAttestation(
          {
            ...(fixtures.attestationCases[0].body as object),
            managedExtensions: profile.managedExtensions,
          },
          boot,
        ),
      ).toStrictEqual(INVALID);
    },
  );

  // 【補足】attestation の各フィクスチャケースに期待どおり答えること。
  it.each(fixtures.attestationCases)(
    'answers the $id attestation case',
    (fixture) => {
      expect(checkManagedContextAttestation(fixture.body, boot)).toStrictEqual(
        fixture.expected,
      );
    },
  );

  // 【補足】設置要求の列を 1 つのインスタンスに順に送り、各手順の応答が期待どおりであること（状態の遷移込み）。
  it.each(fixtures.installationSequences)(
    'replays the $id installation sequence',
    async (sequence) => {
      const installations = new ManagedContextInstallations(boot);
      for (const step of sequence.steps) {
        expect(
          await installations.install(step.request, anyDirectory),
        ).toStrictEqual(step.expected);
      }
    },
  );

  // 【補足】実装が生成する各文書のキーが schema の required と完全一致すること（余計なキーを出さない）。
  it('builds records with exactly the schema keys', async () => {
    const installations = new ManagedContextInstallations(boot);
    const outcome = await installations.install(
      installationRequest,
      anyDirectory,
    );

    expect(sortedKeys(createManagedContextReady(boot, readyPort))).toEqual(
      requiredKeys('readyV2'),
    );
    expect(sortedKeys(createManagedContextAttestationResponse(boot))).toEqual(
      requiredKeys('attestationResponseV3'),
    );
    expect(outcome.status).toBe(200);
    expect(sortedKeys((outcome as { body: object }).body)).toEqual(
      requiredKeys('receipt'),
    );
    expect(sortedKeys(parseManagedContextBoot(boot))).toEqual(
      requiredKeys('bootV2'),
    );
  });

  // 【補足】受理されたケースの contextDigest が computeManagedContextDigest()（managed-workspace-binding.ts）と一致すること。
  it('computes each accepted contextDigest with the W0a digest', () => {
    for (const sequence of fixtures.installationSequences) {
      for (const step of sequence.steps) {
        if (step.expected.status === 200) {
          const request = step.request as {
            readonly binding: Parameters<typeof computeManagedContextDigest>[0];
          };

          expect(step.expected.body.contextDigest).toBe(
            computeManagedContextDigest(request.binding),
          );
        }
      }
    }
  });

  // 【補足】フィクスチャの品質検査: 規則違反のバインディングを持つケースには「生の項目から計算した正しいダイジェスト」が
  // 付いていること。ダイジェストが間違っていると、ダイジェスト不一致だけで拒否されてしまい、規則の検査を
  // 実装していないワーカーでもフィクスチャに合格できてしまうため。
  it('gives each binding that breaks a rule the digest of its raw fields', () => {
    // A digest mismatch alone would then refuse the request, and a worker
    // that enforced no binding rule would still pass the fixtures.
    // （そうでなければ）ダイジェストの不一致だけで要求が拒否され、バインディングの規則を何も強制しない
    // ワーカーでもフィクスチャに合格してしまう。
    const mismatches: string[] = [];
    let checked = 0;
    for (const sequence of fixtures.installationSequences) {
      for (const step of sequence.steps) {
        const request = step.request as {
          readonly binding?: unknown;
          readonly contextDigest?: unknown;
        } | null;
        const binding = request?.binding;
        if (typeof binding !== 'object' || binding === null) {
          continue;
        }
        let valid = true;
        try {
          computeManagedContextDigest(binding as ManagedContextBinding);
        } catch {
          valid = false;
        }
        const raw = rawDigest(binding as Record<string, unknown>);
        if (valid || raw === undefined) {
          continue;
        }
        checked++;
        if (request?.contextDigest !== raw) {
          mismatches.push(sequence.id);
        }
      }
    }

    expect(mismatches).toEqual([]);
    expect(checked).toBeGreaterThan(20);
  });

  // 【補足】同じ設置要求の繰り返しには、最初の受領記録（同一オブジェクト）を返す（冪等）。
  it('returns the original receipt when an installation repeats', async () => {
    const installations = new ManagedContextInstallations(boot);
    const first = await installations.install(
      installationRequest,
      anyDirectory,
    );
    const second = await installations.install(
      structuredClone(installationRequest),
      anyDirectory,
    );

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect((second as { body: unknown }).body).toBe(
      (first as { body: unknown }).body,
    );
    expect(Object.isFrozen((first as { body: unknown }).body)).toBe(true);
  });

  // 【補足】インスタンス（Runtime）ごとに設置状態は独立していること（グローバル状態を共有しない）。
  it('keeps each Runtime its own installations', async () => {
    const first = new ManagedContextInstallations(boot);
    const second = new ManagedContextInstallations(boot);
    const otherSession = { ...installationRequest, sessionId: 'session-2' };

    expect(
      (await first.install(installationRequest, anyDirectory)).status,
    ).toBe(200);
    expect((await second.install(otherSession, anyDirectory)).status).toBe(200);
  });

  // 【補足】ディレクトリ実在確認（verify）は新規設置のときだけ呼ばれ、繰り返しや拒否される要求では呼ばれないこと。
  // 渡されるバインディングは凍結済み（verify 中に書き換えられない）。
  it('verifies the directory of a new installation only', async () => {
    const installations = new ManagedContextInstallations(boot);
    const verified: unknown[] = [];
    const verify = async (binding: unknown) => {
      verified.push(binding);
      return true;
    };

    for (const request of [
      installationRequest,
      structuredClone(installationRequest),
      { ...installationRequest, sessionId: 'session-2' },
      { ...installationRequest, protocolVersion: 2 },
      { ...installationRequest, operationId: 'op-2' },
    ]) {
      await installations.install(request, verify);
    }

    expect(verified).toStrictEqual([
      installationRequest.binding,
      installationRequest.binding,
    ]);
    expect(verified.every((binding) => Object.isFrozen(binding))).toBe(true);
  });

  // 【補足】ディレクトリが確認できなければ 409（利用不可）で、何も記録しない（後で再試行すれば成功できる）。
  it('records nothing when the directory cannot be verified', async () => {
    const installations = new ManagedContextInstallations(boot);
    const sessionId = installationRequest['sessionId'] as string;

    expect(
      await installations.install(installationRequest, async () => false),
    ).toStrictEqual({ status: 409, code: 'managed_context_unavailable' });
    expect(installations.installed(sessionId)).toBeUndefined();
    expect(
      (await installations.install(installationRequest, anyDirectory)).status,
    ).toBe(200);
    expect(installations.installed(sessionId)).toStrictEqual(
      installationRequest.binding,
    );
    expect(installations.installed('session-2')).toBeUndefined();
  });

  // 【補足】第 3 引数は「受け入れ可能か」の判定関数。verify の非同期待ちの間に受け入れが閉じた（seal）場合は
  // 拒否する。閉じた後でも、既に設置済みの要求の繰り返しには元の受領記録を返し、新しい要求は拒否する。
  it('rechecks admission after verification and preserves original receipts after seal', async () => {
    const installations = new ManagedContextInstallations(boot);
    let open = true;
    const refused = await installations.install(
      installationRequest,
      async () => {
        queueMicrotask(() => {
          open = false;
        });
        return true;
      },
      () => open,
    );
    expect(refused).toEqual({
      status: 409,
      code: 'managed_context_unavailable',
    });
    expect(
      installations.installed(installationRequest['sessionId'] as string),
    ).toBeUndefined();
    open = true;
    const original = await installations.install(
      installationRequest,
      anyDirectory,
      () => open,
    );
    open = false;
    expect(
      await installations.install(
        installationRequest,
        async () => {
          throw new Error('Unexpected verify');
        },
        () => open,
      ),
    ).toEqual(original);
    expect(
      await installations.install(
        {
          ...installationRequest,
          operationId: 'op-new',
          sessionId: 'session-new',
        },
        async () => {
          throw new Error('Unexpected verify');
        },
        () => open,
      ),
    ).toEqual({ status: 409, code: 'managed_context_unavailable' });
  });

  // 【補足】verify を止めた状態で 4 つの要求を同時に送り、verify 完了後の再確認で正しく裁かれることを確認:
  // 同一要求は同じ受領記録、同じ操作で別セッション・同じ操作で別コンテキストは 409（競合）。
  it('checks the operation and the Session again after the verification', async () => {
    const installations = new ManagedContextInstallations(boot);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const verify = async () => {
      await released;
      return true;
    };
    const binding = { ...installationRequest.binding, cwdRelative: 'x' };
    const otherContext = {
      ...installationRequest,
      operationId: 'op-2',
      binding,
      contextDigest: computeManagedContextDigest(
        binding as ManagedContextBinding,
      ),
    };

    const outcomes = Promise.all(
      [
        installationRequest,
        structuredClone(installationRequest),
        { ...installationRequest, sessionId: 'session-2' },
        otherContext,
      ].map((request) => installations.install(request, verify)),
    );
    release();
    const [first, repeated, otherSession, changed] = await outcomes;

    expect(first.status).toBe(200);
    expect((repeated as { body: unknown }).body).toBe(
      (first as { body: unknown }).body,
    );
    expect(otherSession).toStrictEqual(CONTEXT_CONFLICT);
    expect(changed).toStrictEqual(CONTEXT_CONFLICT);
  });

  // 【補足】繰り返し要求の verify が失敗しても、その待ち時間中に元の要求が設置を記録していれば、その受領記録を返す。
  it('answers a failed verification with a receipt recorded meanwhile', async () => {
    const installations = new ManagedContextInstallations(boot);
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => (releaseFirst = resolve));
    let releaseSecond!: () => void;
    const second = new Promise<void>((resolve) => (releaseSecond = resolve));

    const original = installations.install(installationRequest, async () => {
      await first;
      return true;
    });
    const repeated = installations.install(
      structuredClone(installationRequest),
      async () => {
        await second;
        return false;
      },
    );
    releaseFirst();
    const recorded = await original;
    releaseSecond();

    expect(recorded.status).toBe(200);
    expect((await repeated) as { body: unknown }).toHaveProperty(
      'body',
      (recorded as { body: unknown }).body,
    );
  });

  // 【補足】parseManagedContextBoot() は入力のコピーを凍結して返すので、呼び出し元が入力を書き換えても影響しない。
  it('returns a frozen copy of the boot document', () => {
    const input = structuredClone(boot) as unknown as Record<string, unknown>;
    const parsed = parseManagedContextBoot(input);
    input['mountRoot'] = '/elsewhere';

    expect(parsed).not.toBe(input);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(parsed.mountRoot).toBe(boot.mountRoot);
  });

  // 【補足】withChangingField() で 2 回目の読み取りに不正値を返すようにしても、実装は各項目を 1 回だけ読むので
  // 検証済みの値が使われる（TOCTOU 対策）。
  it('reads each boot field once, so the checked value is kept', () => {
    for (const field of requiredKeys('bootV2')) {
      const changing = withChangingField(
        boot as unknown as Record<string, unknown>,
        field,
        (boot as unknown as Record<string, unknown>)[field],
        field === 'epoch' ? 0 : '',
      );

      expect(parseManagedContextBoot(changing.value)).toStrictEqual(boot);
      expect(changing.reads()).toBe(1);
    }
  });

  // 【補足】設置要求とそのバインディングの各項目も 1 回しか読まないこと。
  it('reads each installation field once, so the checked value is used', async () => {
    for (const field of requiredKeys('installationRequest')) {
      if (field === 'binding') continue;
      const changing = withChangingField(
        installationRequest,
        field,
        installationRequest[field],
        field === 'protocolVersion' ? 2 : 'other/value',
      );

      expect(
        await new ManagedContextInstallations(boot).install(
          changing.value,
          anyDirectory,
        ),
      ).toStrictEqual(firstInstallation.expected);
      expect(changing.reads()).toBe(1);
    }
    for (const field of requiredKeys('binding')) {
      const changing = withChangingField(
        installationRequest.binding,
        field,
        installationRequest.binding[field],
        '../escape',
      );
      const request = { ...installationRequest, binding: changing.value };

      expect(
        await new ManagedContextInstallations(boot).install(
          request,
          anyDirectory,
        ),
      ).toStrictEqual(firstInstallation.expected);
      expect(changing.reads()).toBe(1);
    }
  });

  // 【補足】JavaScript では関数もオブジェクトなので、Object.assign で必要なキーを全部持たせた関数が作れる。
  // 「プレーンなオブジェクトか」を確認せずキーだけ見ていると受理してしまうので、それを拒否することを確認する。
  it('refuses a function that carries every key', async () => {
    // Object.keys lists exactly the fixture keys on these functions.
    // これらの関数に対する Object.keys は、フィクスチャのキーちょうどを列挙する。
    const callable = <T extends object>(value: T) =>
      Object.assign(() => undefined, value);

    expect(() => parseManagedContextBoot(callable(boot))).toThrow(
      INVALID_BOOT_MESSAGE,
    );
    expect(isManagedContextReady(callable(fixtures.ready), boot)).toBe(false);
    expect(
      checkManagedContextAttestation(
        callable(fixtures.attestationCases[0].body as object),
        boot,
      ),
    ).toStrictEqual({
      status: 400,
      code: 'managed_runtime_attestation_invalid',
    });
    expect(
      await new ManagedContextInstallations(boot).install(
        callable(installationRequest),
        anyDirectory,
      ),
    ).toStrictEqual({
      status: 400,
      code: 'managed_runtime_attestation_invalid',
    });
    expect(
      await new ManagedContextInstallations(boot).install(
        {
          ...installationRequest,
          binding: callable(installationRequest.binding),
        },
        anyDirectory,
      ),
    ).toStrictEqual({
      status: 400,
      code: 'managed_runtime_attestation_invalid',
    });
  });

  // 【補足】範囲外・小数・負数・NaN のポートでは ready 文書を作らず例外にする。
  it.each([0, 65536, 1.5, -1, Number.NaN])(
    'refuses to build a ready record for port %s',
    (port) => {
      expect(() => createManagedContextReady(boot, port)).toThrow(
        'Managed context ready port is invalid.',
      );
    },
  );

  // 【補足】boot を受け取るすべての関数・コンストラクターが、渡された boot を毎回検証すること。
  it('validates the boot document wherever one is passed', () => {
    const invalid = { ...boot, version: 1 } as unknown as ManagedContextBoot;

    expect(() => createManagedContextReady(invalid, readyPort)).toThrow(
      INVALID_BOOT_MESSAGE,
    );
    expect(() => isManagedContextReady(fixtures.ready, invalid)).toThrow(
      INVALID_BOOT_MESSAGE,
    );
    expect(() => createManagedContextAttestationResponse(invalid)).toThrow(
      INVALID_BOOT_MESSAGE,
    );
    expect(() =>
      checkManagedContextAttestation(fixtures.attestationResponse, invalid),
    ).toThrow(INVALID_BOOT_MESSAGE);
    expect(() => new ManagedContextInstallations(invalid)).toThrow(
      INVALID_BOOT_MESSAGE,
    );
  });

  // 【補足】boot に含まれる Bearer トークン（秘密）が、エラーメッセージやどの応答にも含まれないこと（漏洩防止）。
  it('never echoes the bearer token', async () => {
    const token = 'secret-token-value';
    const secretBoot = { ...boot, token };
    let message = '';
    try {
      parseManagedContextBoot({ ...secretBoot, epoch: 0 });
    } catch (error) {
      message = (error as Error).message;
    }
    const installations = new ManagedContextInstallations(secretBoot);
    const installed = await installations.install(
      installationRequest,
      anyDirectory,
    );
    const outputs = [
      createManagedContextReady(secretBoot, readyPort),
      createManagedContextAttestationResponse(secretBoot),
      checkManagedContextAttestation(
        fixtures.attestationCases[0].body,
        secretBoot,
      ),
      checkManagedContextAttestation({}, secretBoot),
      installed,
      await installations.install(installationRequest, anyDirectory),
      await installations.install(
        { ...installationRequest, operationId: 'op/1' },
        anyDirectory,
      ),
    ];

    expect(message).toBe(INVALID_BOOT_MESSAGE);
    expect(installed.status).toBe(200);
    expect(JSON.stringify(outputs)).not.toContain(token);
  });

  // 【補足】各規則が許す最大の値（JSON にすると膨らむ文字: `"` や `\` は 2 倍、制御文字やサロゲートは 6 バイト）で
  // 文書を作っても、ルートのリクエスト本文上限（16KiB）に収まることを確認。上限が小さすぎて正当な要求が
  // 弾かれる事故を防ぐ。
  it('keeps the largest records within their body limits', async () => {
    // Backslashes and quotes double when JSON-encoded; C0 controls and lone
    // surrogates take six bytes. These values are the largest each rule
    // allows.
    // バックスラッシュと引用符は JSON エンコードで 2 倍になり、C0 制御文字と孤立サロゲートは 6 バイトになる。
    // これらの値は各規則が許す最大値である。
    const largest = parseManagedContextBoot({
      ...boot,
      runtimeInstanceId: 'i'.repeat(128),
      runtimeIncarnation: 'n'.repeat(128),
      leaseId: 'l'.repeat(128),
      provisionRequestId: 'p'.repeat(128),
      epoch: Number.MAX_SAFE_INTEGER,
      tenantId: 't'.repeat(128),
      workspaceId: 'w'.repeat(128),
      workspaceGeneration: '9223372036854775807',
      storageId: '"'.repeat(256),
      mountRoot: '\\'.repeat(4096),
    });
    const binding = {
      tenantId: largest.tenantId,
      workspaceId: largest.workspaceId,
      workspaceGeneration: largest.workspaceGeneration,
      storageId: largest.storageId,
      cwdRelative: '\u{1D11E}'.repeat(1024),
      contextConfigRef: '"'.repeat(512),
      contextRevision: '9223372036854775807',
    };
    const request = {
      protocolVersion: 3,
      managedContext: MANAGED_CONTEXT_PROTOCOL,
      operationId: 'o'.repeat(128),
      sessionId: '\u0001'.repeat(512),
      binding,
      contextDigest: computeManagedContextDigest(binding),
    };
    const attestation = {
      protocolVersion: 3,
      managedContext: MANAGED_CONTEXT_PROTOCOL,
      provisionRequestId: largest.provisionRequestId,
      tenantId: largest.tenantId,
      workspaceId: largest.workspaceId,
      workspaceGeneration: largest.workspaceGeneration,
      storageId: largest.storageId,
      mountRoot: largest.mountRoot,
      capabilityDigest: largest.capabilityDigest,
      isolationClass: largest.isolationClass,
    };
    const installed = await new ManagedContextInstallations(largest).install(
      request,
      anyDirectory,
    );
    const answered = checkManagedContextAttestation(attestation, largest);
    const bytes = (value: unknown) =>
      Buffer.byteLength(JSON.stringify(value), 'utf8');

    expect(installed.status).toBe(200);
    expect(answered.status).toBe(200);
    for (const record of [
      request,
      (installed as { body: object }).body,
      attestation,
      (answered as { body: object }).body,
    ]) {
      expect(bytes(record)).toBeLessThanOrEqual(
        MANAGED_CONTEXT_ROUTES[0].requestBodyLimitBytes,
      );
    }
    expect(
      MANAGED_CONTEXT_ROUTES.map((route) => route.requestBodyLimitBytes),
    ).toEqual([16384, 16384]);
  });

  // 【補足】フィクスチャに出てくる拒否（ステータス + コード）がすべて、フィクスチャのエラー表に載っていること。
  it('lists every refusal of the fixtures in the error table', () => {
    const table = new Set(
      fixtures.errors.map((error) => `${error.status} ${error.code}`),
    );
    const refusals = [
      ...fixtures.attestationCases.map((fixture) => fixture.expected),
      ...fixtures.installationSequences.flatMap((sequence) =>
        sequence.steps.map((step) => step.expected),
      ),
    ].filter((outcome) => outcome.status !== 200) as Array<{
      status: number;
      code: string;
    }>;

    expect(refusals.length).toBeGreaterThan(0);
    for (const refusal of refusals) {
      expect(table.has(`${refusal.status} ${refusal.code}`)).toBe(true);
    }
    expect(INVALID).toStrictEqual(
      fixtures.attestationCases.find((f) => f.id === 'array-body')?.expected,
    );
  });
});
