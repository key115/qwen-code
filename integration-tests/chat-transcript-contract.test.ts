// 【補足】このファイルの役割: チャット履歴（transcript）の「ホスト横断契約（cross-host contract）」を検証する統合テスト。
// 同じ会話を daemon イベント / ACP セッション更新 / chat-records（JSONL 記録）の 3 系統から取り込み、
// Web Shell・Tauri・VS Code・HTML エクスポートの各消費者（consumer）で意味とブロック ID が一致し続けることを固定する。
// 入力は integration-tests/fixtures/chat-transcript-contract/v1/ 配下のフィクスチャ（期待値 JSON と SHA-256 ハッシュ付き）。
// 主な検証対象: packages/sdk の projectChatRecordsToDaemonTranscript、
// packages/cli/src/ui/utils/export/export-transcript-document.ts の createExportTranscriptDocumentV1、
// packages/web-shell/client/adapters/transcriptToMessages.ts の transcriptBlocksToDaemonMessages、
// integration-tests/helpers/chat-transcript-contract.ts のアダプタ群。
// フィクスチャやスキーマが無断で変わるとハッシュ比較で失敗するため、契約変更は意図的な更新を強制される。
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SchemaValidator } from '@qwen-code/qwen-code-core';
import { DAEMON_ERROR_KINDS, type DaemonEvent } from '@qwen-code/sdk/daemon';
import { projectChatRecordsToDaemonTranscript } from '@qwen-code/sdk/daemon/transcript';
import { createExportTranscriptDocumentV1 } from '../packages/cli/src/ui/utils/export/export-transcript-document.js';
import { transcriptBlocksToDaemonMessages } from '../packages/web-shell/client/adapters/transcriptToMessages.js';
import {
  adaptAcpTranscriptUpdates,
  adaptDirectDaemonEvents,
  projectStableTranscriptBlockIds,
  readJsonLines,
  stableTailIdentity,
} from './helpers/chat-transcript-contract.js';

// 【補足】ESM には CommonJS の __dirname が無いため、import.meta.url（file:// URL）から
// fileURLToPath → dirname でこのファイルのディレクトリを求め、その親をリポジトリルートとしている。
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = resolve(
  repoRoot,
  'integration-tests/fixtures/chat-transcript-contract/v1',
);
// 【補足】ケース共通のフィクスチャ（能力マトリクスと manifest スキーマ）の期待 SHA-256。
// `as const` でキーと値をリテラル型として固定する（Java の static final 定数マップに近いが、型レベルでも値が固定される）。
const sharedFixtureHashes = {
  'capability-matrix.md':
    'f726f64d41152f0a31636d14d40f34d9d9acab0636143719d60f31df477928cc',
  'schema/manifest.schema.json':
    'c6c72f87a9fafff94ba62cd031259a6fdf7235277a8638be21aa26cc3366f3fa',
} as const;
const casesRoot = resolve(fixtureRoot, 'cases');
const caseRoot = resolve(fixtureRoot, 'cases/representative');
// 【補足】安定ブロック ID を導出する際のスコープ（ワークスペース:セッション）。同じ値を使うことで ID 比較が可能になる。
const scopeKey = 'workspace-a:session-a';

// 【補足】以下の interface は各フィクスチャ JSON の形を表す。readonly は Java の final フィールドに相当し、
// テスト中に期待値を誤って書き換えないことを型で保証する。
// FixtureManifest: manifest.json（入力ソース・能力・消費者・各証拠ファイルのハッシュ）。
interface FixtureManifest {
  readonly fixtureVersion: number;
  readonly name: string;
  readonly generatorVersion: string;
  readonly sources: readonly string[];
  readonly capabilities: readonly string[];
  readonly consumers: readonly string[];
  readonly expectedDiagnostics: readonly string[];
  readonly normalizedFields: readonly string[];
  readonly complete: boolean;
  readonly hashes: Readonly<Record<string, string>>;
}

// 【補足】ExpectedModel: chat-records から投影したブロックの種類・テキスト・元レコード ID の期待値。
// ExpectedRenderItems: 描画用メッセージ（role など）の期待値。ExpectedExport: エクスポート文書の期待値。
// ExpectedGate: VS Code でどちらの経路（ACP か daemon 直結か）を採用するかの判定結果。
interface ExpectedModel {
  readonly kinds: readonly string[];
  readonly texts: readonly string[];
  readonly sourceRecordIds: readonly (readonly string[])[];
  readonly rawFreeToolResult: string;
}

interface ExpectedRenderItems {
  readonly roles: readonly string[];
  readonly expectedTextContent: readonly string[];
  readonly runtimeFields: readonly string[];
  readonly expectedToolArgs: Readonly<Record<string, unknown>>;
  readonly expectedToolResult: unknown;
}

interface ExpectedExport {
  readonly schemaVersion: number;
  readonly forbiddenFields: readonly string[];
  readonly frozenErrorKinds: readonly string[];
  readonly expectedToolResult: string;
  readonly timestamps: number;
}

interface ExpectedGate {
  readonly overall: 'pass' | 'fail';
  readonly selectedVscodePath: 'acp' | 'direct-daemon' | null;
  readonly candidates: Readonly<
    Record<'directDaemon' | 'acp', { readonly status: 'pass' | 'fail' }>
  >;
  readonly blockers: readonly string[];
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// 【補足】ディレクトリを再帰的に走査し、root からの相対パス（OS に依らず '/' 区切り）を列挙する。
// manifest に宣言されていない余分なファイルが紛れ込んでいないかの検査に使う。
function listFixtureFiles(directory: string, root = directory): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = resolve(directory, entry.name);
    if (entry.isDirectory()) return listFixtureFiles(entryPath, root);
    if (!entry.isFile()) return [];
    return [relative(root, entryPath).split(sep).join('/')];
  });
}

// 【補足】manifest が JSON Schema に厳密適合することに加え、スキーマ自体が緩められていないこと
// （additionalProperties: false、配列の uniqueItems、capabilities の minItems: 1、ハッシュが 64 桁 hex）も確認する。
function expectManifestToMatchSchema(
  manifest: FixtureManifest,
  schema: Record<string, unknown>,
): void {
  expect(SchemaValidator.validateStrict(schema, manifest)).toBeNull();
  const properties = schema['properties'] as Record<string, unknown>;
  const required = schema['required'] as string[];
  expect(schema['additionalProperties']).toBe(false);
  expect(Object.keys(manifest).every((key) => key in properties)).toBe(true);
  for (const key of required) expect(manifest).toHaveProperty(key);
  const hashSchema = (
    properties['hashes'] as { additionalProperties: { pattern: string } }
  ).additionalProperties;
  for (const key of ['sources', 'consumers', 'capabilities']) {
    expect((properties[key] as { uniqueItems?: boolean }).uniqueItems).toBe(
      true,
    );
  }
  expect((properties['capabilities'] as { minItems?: number }).minItems).toBe(
    1,
  );
  expect(hashSchema.pattern).toBe('^[a-f0-9]{64}$');
  const pattern = new RegExp(hashSchema.pattern, 'u');
  for (const hash of Object.values(manifest.hashes))
    expect(hash).toMatch(pattern);
}

// 【補足】JSON Schema 全体を再帰的にたどり、どこかの `properties` で宣言されたプロパティ名をすべて集める。
// エクスポートスキーマに禁止フィールド（生データ等）が宣言されていないかの確認に使う。
function collectDeclaredSchemaProperties(
  value: unknown,
  names = new Set<string>(),
): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectDeclaredSchemaProperties(item, names);
    return names;
  }
  if (!value || typeof value !== 'object') return names;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'properties' && item && typeof item === 'object') {
      for (const propertyName of Object.keys(item)) names.add(propertyName);
    }
    collectDeclaredSchemaProperties(item, names);
  }
  return names;
}

// 【補足】任意の値（実データ）に現れるオブジェクトのキーを再帰的にすべて集める。
// 実際に生成されたエクスポート文書に禁止フィールドが含まれないことの確認に使う。
function collectObjectKeys(
  value: unknown,
  keys = new Set<string>(),
): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectObjectKeys(item, keys);
    return keys;
  }
  if (!value || typeof value !== 'object') return keys;
  for (const [key, item] of Object.entries(value)) {
    keys.add(key);
    collectObjectKeys(item, keys);
  }
  return keys;
}

describe('chat transcript cross-host contract', () => {
  // 【補足】テスト 1: 契約の「固定（lock）」。manifest の内容とスキーマ適合、エクスポートスキーマの厳格さ
  // （全オブジェクトが additionalProperties: false、ブロック種別 10 種、ツールプレビュー 14 種、
  // errorKind が SDK の DAEMON_ERROR_KINDS と一致、生データ系フィールドの不在）、
  // 全フィクスチャファイルのハッシュ一致と余分なファイルの不在、能力マトリクスに未決事項（TBD/unknown）が無いこと、
  // VS Code 経路ゲートが「両候補 pass だが未選択（overall: fail）」であること、
  // rendererVersion が厳密な semver（または 64 桁ハッシュ）のみ許すことを検証する。
  // これにより、契約の一部だけを黙って変える変更を検出できる。
  it('locks fixture hashes, schemas, consumers, and capability decisions', () => {
    const manifest = readJson<FixtureManifest>(
      resolve(caseRoot, 'manifest.json'),
    );
    const manifestSchema = readJson<Record<string, unknown>>(
      resolve(fixtureRoot, 'schema/manifest.schema.json'),
    );
    const exportSchema = readJson<Record<string, unknown>>(
      resolve(
        repoRoot,
        'packages/cli/src/ui/utils/export/export-transcript-document-v1.schema.json',
      ),
    );
    const expectedExport = readJson<ExpectedExport>(
      resolve(caseRoot, 'expected-export.json'),
    );
    const expectedGate = readJson<ExpectedGate>(
      resolve(caseRoot, 'expected-gate.json'),
    );
    const matrix = readFileSync(
      resolve(fixtureRoot, 'capability-matrix.md'),
      'utf8',
    );

    expect(manifest.fixtureVersion).toBe(1);
    expectManifestToMatchSchema(manifest, manifestSchema);
    expect(manifest.complete).toBe(true);
    expect(new Set(manifest.sources)).toEqual(
      new Set(['daemon', 'acp', 'chat-records']),
    );
    expect(manifest.name).toBe('representative');
    expect(manifest.generatorVersion).toBe('chat-transcript-prevalidation-v1');
    expect(new Set(manifest.capabilities)).toEqual(
      new Set([
        'text-thinking-usage-images',
        'streaming-replay-prepend',
        'tools-plan-permission',
        'render-action-identity',
        'scope-generation',
        'export-security-network-budgets',
      ]),
    );
    expect(new Set(manifest.consumers)).toEqual(
      new Set(['web', 'tauri', 'vscode', 'html']),
    );
    expect(manifest.expectedDiagnostics).toEqual([]);
    expect(manifest.normalizedFields).toEqual([
      'clientReceivedAt',
      'createdAt',
      'updatedAt',
    ]);
    expect(manifestSchema['additionalProperties']).toBe(false);
    expect(exportSchema['additionalProperties']).toBe(false);
    const exportDefinitions = exportSchema['$defs'] as Record<string, unknown>;
    const metadataSchema = exportDefinitions['metadata'] as {
      properties: Record<string, unknown>;
    };
    expect(metadataSchema.properties).not.toHaveProperty('sessionLabel');
    const toolPreviewSchema = exportDefinitions['toolPreview'] as {
      oneOf: Array<Record<string, unknown>>;
    };
    expect(toolPreviewSchema.oneOf).toHaveLength(14);
    expect(
      toolPreviewSchema.oneOf
        .filter((entry) => !('$ref' in entry))
        .every((entry) => entry['additionalProperties'] === false),
    ).toBe(true);
    for (const definition of Object.values(exportDefinitions)) {
      const entry = definition as Record<string, unknown>;
      if (entry['type'] === 'object') {
        expect(entry['additionalProperties']).toBe(false);
      }
    }
    const permissionBlockSchema = exportDefinitions['permissionBlock'] as {
      properties: {
        resolved: { enum: string[] };
      };
    };
    expect(permissionBlockSchema.properties.resolved.enum).toEqual([
      'approved',
      'rejected',
      'cancelled',
      'expired',
      'resolved',
    ]);
    for (const definitionName of ['statusBlock', 'errorBlock']) {
      const definition = exportDefinitions[definitionName] as {
        properties: { errorKind: { enum: string[] } };
      };
      expect(definition.properties.errorKind.enum).toEqual(
        expectedExport.frozenErrorKinds,
      );
    }
    expect(expectedExport.frozenErrorKinds).toEqual(DAEMON_ERROR_KINDS);
    const toolBlock = exportDefinitions['toolBlock'] as {
      properties: Record<string, unknown>;
    };
    const statusBlock = exportDefinitions['statusBlock'] as {
      properties: Record<string, unknown>;
    };
    const errorBlock = exportDefinitions['errorBlock'] as {
      properties: Record<string, unknown>;
    };
    expect(toolBlock.properties).not.toHaveProperty('content');
    expect(statusBlock.properties).not.toHaveProperty('data');
    expect(errorBlock.properties).not.toHaveProperty('data');
    const permissionOption = exportDefinitions['permissionOption'] as {
      properties: { raw: { const: unknown } };
    };
    expect(permissionOption.properties.raw.const).toBeNull();
    const declaredExportProperties =
      collectDeclaredSchemaProperties(exportSchema);
    for (const field of expectedExport.forbiddenFields) {
      expect(declaredExportProperties.has(field), field).toBe(false);
    }
    const blockSchema = exportDefinitions['block'] as {
      oneOf: Array<{ $ref: string }>;
    };
    expect(blockSchema.oneOf).toHaveLength(10);
    for (const { $ref } of blockSchema.oneOf) {
      const definitionName = $ref.replace('#/$defs/', '');
      const definition = exportDefinitions[definitionName] as Record<
        string,
        unknown
      >;
      expect(definition['additionalProperties']).toBe(false);
      const kind = (definition['properties'] as Record<string, unknown>)[
        'kind'
      ] as Record<string, unknown>;
      expect(typeof kind['const']).toBe('string');
    }
    const declaredCaseFiles = readdirSync(casesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => {
        const fixtureCaseRoot = resolve(casesRoot, entry.name);
        const fixtureCaseManifest = readJson<FixtureManifest>(
          resolve(fixtureCaseRoot, 'manifest.json'),
        );
        expectManifestToMatchSchema(fixtureCaseManifest, manifestSchema);
        const evidenceFiles = Object.keys(fixtureCaseManifest.hashes);
        expect(listFixtureFiles(fixtureCaseRoot).sort()).toEqual(
          ['manifest.json', ...evidenceFiles].sort(),
        );
        for (const [relativePath, expectedHash] of Object.entries(
          fixtureCaseManifest.hashes,
        )) {
          expect(sha256(resolve(fixtureCaseRoot, relativePath))).toBe(
            expectedHash,
          );
        }
        return ['manifest.json', ...evidenceFiles].map(
          (path) => `cases/${entry.name}/${path}`,
        );
      });
    expect(listFixtureFiles(fixtureRoot).sort()).toEqual(
      [...Object.keys(sharedFixtureHashes), ...declaredCaseFiles].sort(),
    );
    for (const [relativePath, expectedHash] of Object.entries(
      sharedFixtureHashes,
    )) {
      expect(sha256(resolve(fixtureRoot, relativePath))).toBe(expectedHash);
    }
    expect(matrix).toContain('pass; stable under append/prepend/replay');
    expect(matrix).toContain('deferred; product selection moves to MR2B');
    expect(matrix).not.toMatch(/\b(?:TBD|unknown)\b/i);
    expect(expectedGate).toMatchObject({
      overall: 'fail',
      selectedVscodePath: null,
      candidates: {
        directDaemon: { status: 'pass' },
        acp: { status: 'pass' },
      },
    });
    expect(expectedGate.blockers).not.toHaveLength(0);

    const exportProperties = exportSchema['properties'] as Record<
      string,
      Record<string, unknown>
    >;
    const rendererVersionPattern = new RegExp(
      exportProperties['rendererVersion']?.['pattern'] as string,
      'u',
    );
    for (const validVersion of [
      '1.2.3',
      '1.2.3-beta.1+build.7',
      'a'.repeat(64),
    ]) {
      expect(rendererVersionPattern.test(validVersion), validVersion).toBe(
        true,
      );
    }
    for (const invalidVersion of [
      'latest',
      '^1.2.3',
      '>=1.2.3',
      '1.2',
      '1.2.3 || 2.0.0',
      'not-a-version',
    ]) {
      expect(rendererVersionPattern.test(invalidVersion), invalidVersion).toBe(
        false,
      );
    }
  });

  // 【補足】テスト 2: chat-records → daemon transcript ブロック → 描画メッセージ、および
  // chat-records → エクスポート文書 → 安全なツール投影（safeToolProjection）付き描画メッセージ、の 2 経路を比較する。
  // ランタイム側はツールの生の引数・結果（rawInput/rawOutput）を保持し、エクスポート側はそれらを除去しても
  // 役割（role）・本文・ツール結果のプレビューといった文書の意味が保たれること、
  // タイムスタンプが正規化されること、禁止フィールドが出力に漏れないことを確認する。
  it('keeps document semantics after all raw renderer fields are removed', () => {
    const records = readJsonLines(resolve(caseRoot, 'chat-records.jsonl'));
    const expected = readJson<ExpectedModel>(
      resolve(caseRoot, 'expected-model.json'),
    );
    const expectedRender = readJson<ExpectedRenderItems>(
      resolve(caseRoot, 'expected-render-items.json'),
    );
    const expectedExport = readJson<ExpectedExport>(
      resolve(caseRoot, 'expected-export.json'),
    );
    const projection = projectChatRecordsToDaemonTranscript(records);
    const runtimeMessages = transcriptBlocksToDaemonMessages(projection.blocks);
    const exportDocument = createExportTranscriptDocumentV1(
      records,
      { startTime: '2026-08-16T00:00:00.000Z' },
      {
        rendererVersion: '0.21.11-contract-probe.1',
        exportedAt: '2026-08-16T01:00:00.000Z',
      },
    );
    const messages = transcriptBlocksToDaemonMessages(exportDocument.blocks, {
      safeToolProjection: true,
    });
    const exportedKeys = collectObjectKeys(exportDocument);

    expect(projection.complete).toBe(true);
    expect(projection.diagnostics).toEqual([]);
    expect(projection.blocks.map((block) => block.kind)).toEqual(
      expected.kinds,
    );
    expect(
      projection.blocks.map((block) => block.sourceRecordIds ?? []),
    ).toEqual(expected.sourceRecordIds);
    expect(
      projection.blocks.flatMap((block) =>
        'text' in block && typeof block.text === 'string' ? [block.text] : [],
      ),
    ).toEqual(expected.texts);
    expect(messages.map((message) => message.role)).toEqual(
      expectedRender.roles,
    );
    expect(
      messages.flatMap((message) =>
        'content' in message && typeof message.content === 'string'
          ? [message.content]
          : [],
      ),
    ).toEqual(expectedRender.expectedTextContent);
    expect(
      messages.find((message) => message.role === 'tool_group')?.tools[0]
        ?.rawOutput,
    ).toBe(expected.rawFreeToolResult);
    expect(
      projection.blocks.find((block) => block.kind === 'tool'),
    ).toMatchObject({
      rawInput: expectedRender.expectedToolArgs,
      rawOutput: expectedRender.expectedToolResult,
    });
    expect(
      runtimeMessages.find((message) => message.role === 'tool_group'),
    ).toMatchObject({
      tools: [
        {
          args: expectedRender.expectedToolArgs,
          rawOutput: expectedRender.expectedToolResult,
        },
      ],
    });
    expect(expectedRender.runtimeFields).toEqual(['rawInput', 'rawOutput']);
    expect(messages.every((message) => message.id.length > 0)).toBe(true);
    expect(exportDocument.schemaVersion).toBe(expectedExport.schemaVersion);
    expect(
      exportDocument.blocks.find((block) => block.kind === 'tool')
        ?.resultPreview,
    ).toMatchObject({
      kind: 'text',
      text: expectedExport.expectedToolResult,
    });
    expect(
      exportDocument.blocks.every(
        (block) =>
          block.clientReceivedAt === expectedExport.timestamps &&
          block.createdAt === expectedExport.timestamps &&
          block.updatedAt === expectedExport.timestamps,
      ),
    ).toBe(true);
    for (const field of expectedExport.forbiddenFields) {
      expect(exportedKeys.has(field), field).toBe(false);
    }
  });

  // 【補足】テスト 3: VS Code の 2 候補経路（daemon イベント直結 / ACP 更新）で、ブロック ID が安定していることを検証する。
  // 先頭 1 件を欠いた「末尾だけ（tail）」の入力から作ったブロック ID が、完全な入力の対応部分と一致すれば、
  // 再接続・リプレイ・前方追加（prepend）の際も UI 上の同一性が保たれる。
  // さらに、segmentId を持つ ACP チャンク、同一 segmentId の差分チャンク、
  // ID が重複するケース・識別情報が欠けたケース（いずれも compatible: false になるべき）も確認する。
  it('keeps identity stable in both VS Code candidates', () => {
    const daemonEvents = readJsonLines(
      resolve(caseRoot, 'daemon-events.jsonl'),
    ) as DaemonEvent[];
    const acpUpdates = readJsonLines(
      resolve(caseRoot, 'acp-session-updates.jsonl'),
    );
    const direct = adaptDirectDaemonEvents(daemonEvents, scopeKey);
    const directTail = adaptDirectDaemonEvents(daemonEvents.slice(1), scopeKey);
    const acp = adaptAcpTranscriptUpdates(acpUpdates, scopeKey);
    const acpTail = adaptAcpTranscriptUpdates(acpUpdates.slice(1), scopeKey);

    const taggedAcpSegments = ['first ', 'second'].map((text, index) => ({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
      _meta: {
        qwenTranscript: {
          segmentId: `record-${index + 1}:0`,
          sourceRecordIds: [`record-${index + 1}`],
        },
      },
    }));
    const completeTaggedAcp = adaptAcpTranscriptUpdates(
      taggedAcpSegments,
      scopeKey,
    );
    const tailTaggedAcp = adaptAcpTranscriptUpdates(
      taggedAcpSegments.slice(1),
      scopeKey,
    );
    const deltaUpdates = ['first ', 'second'].map((text) => ({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
      _meta: {
        qwenTranscript: {
          segmentId: 'prompt-multi-delta:assistant:0',
        },
      },
    }));
    const completeDelta = adaptAcpTranscriptUpdates(deltaUpdates, scopeKey);
    const tailDelta = adaptAcpTranscriptUpdates(
      deltaUpdates.slice(1),
      scopeKey,
    );

    // 【補足】stableTailIdentity(complete, tail, offset) は complete の offset 番目以降と tail の
    // ブロック ID・メッセージ ID/role が一致するかを返す（integration-tests/helpers/chat-transcript-contract.ts）。
    // 差分チャンクは 1 ブロックに統合されるため offset 0 で比較している。
    expect(stableTailIdentity(direct, directTail)).toBe(true);
    expect(stableTailIdentity(acp, acpTail)).toBe(true);
    expect(stableTailIdentity(completeTaggedAcp, tailTaggedAcp)).toBe(true);
    expect(stableTailIdentity(completeDelta, tailDelta, 0)).toBe(true);

    const taggedBlock = completeTaggedAcp.blocks.find(
      (block) => block.kind === 'assistant',
    );
    expect(taggedBlock).toBeDefined();
    const duplicateIdentity = projectStableTranscriptBlockIds(
      [taggedBlock!, { ...taggedBlock!, id: 'duplicate-runtime-id' }],
      scopeKey,
    );
    const missingIdentity = projectStableTranscriptBlockIds(
      [
        {
          ...taggedBlock!,
          id: 'missing-runtime-id',
          segmentId: undefined,
          sourceRecordIds: undefined,
        },
      ],
      scopeKey,
    );

    expect(duplicateIdentity.compatible).toBe(false);
    expect(stableTailIdentity(duplicateIdentity, duplicateIdentity, 0)).toBe(
      false,
    );
    expect(missingIdentity.compatible).toBe(false);
    expect(stableTailIdentity(missingIdentity, missingIdentity, 0)).toBe(false);
  });
});
