/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APPROVAL_MODES,
  SESSION_TRANSCRIPT_MAX_LIMIT,
  REASONING_EFFORT_TIERS,
} from '@qwen-code/qwen-code-core';
import { DaemonClient, WorkspaceDaemonClient } from '@qwen-code/sdk/daemon';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { SERVE_CAPABILITY_REGISTRY } from './capabilities.js';
import {
  RESTORE_LOAD_REQUEST_FIELDS,
  RESTORE_RESUME_REQUEST_FIELDS,
} from './routes/restore-request-fields.js';
import {
  MAX_BATCH_WORKSPACES,
  MAX_MEMBER_BYTES,
  MAX_SELECTOR_CHARS,
} from './workspace-route-runtime.js';

// 【補足】このファイルの役割: `qwen serve` デーモンの REST API について、「ドキュメントと実装の契約」を
// 機械的に検証するテスト。実行時の HTTP 応答は見ず、次の成果物どうしの整合を静的に突き合わせる:
// - docs/developers/rest-api-integration.md（統合ガイド）と、その中のルート表
// - docs/developers/qwen-serve-protocol.md（プロトコル仕様。ルートごとの見出し＝アンカー）
// - docs/developers/daemon-rest-api-reference.md（リファレンス索引表）
// - docs/developers/daemon-rest-api.openapi.json（OpenAPI 3.1 文書）
// - docs/developers/examples/daemon-client-quickstart.md（SDK クイックスタート）
// - packages/cli/src/serve 配下で実際に app./router. に登録されたルート（TypeScript コンパイラ API で抽出）
// - SDK（@qwen-code/sdk/daemon の DaemonClient / WorkspaceDaemonClient）のメソッド、
//   capabilities.ts の SERVE_CAPABILITY_REGISTRY、ランタイム側の定数（上限値など）
// ドキュメントの更新漏れ・リンク切れ・SDK や実装とのずれを CI で検出するのが目的。

// 【補足】リポジトリのルートと、検証対象のドキュメントの絶対パス。import.meta.url はこの ESM モジュール自身の
// URL（file://...）で、fileURLToPath でファイルパスに変換している（CommonJS の __dirname に相当する処理）。
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../..',
);
const GUIDE = path.join(REPO_ROOT, 'docs/developers/rest-api-integration.md');
const PROTOCOL = path.join(REPO_ROOT, 'docs/developers/qwen-serve-protocol.md');
const REFERENCE = path.join(
  REPO_ROOT,
  'docs/developers/daemon-rest-api-reference.md',
);
const OPENAPI = path.join(
  REPO_ROOT,
  'docs/developers/daemon-rest-api.openapi.json',
);
const QUICKSTART = path.join(
  REPO_ROOT,
  'docs/developers/examples/daemon-client-quickstart.md',
);
const SERVE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Operations the guide presents as the supported integration surface. （ガイドがサポート対象の統合 API として提示する操作の一覧） */
// 【補足】"METHOD /path" 形式。パスパラメータは Express 記法（:id）で書く。ガイドの表・OpenAPI・実装の
// 登録ルート・プロトコル見出しのすべてがこの一覧と一致することを、以下のテストで確認する。
const GUIDE_OPERATIONS: readonly string[] = [
  'GET /health',
  'GET /capabilities',
  'POST /session',
  'DELETE /session/:id',
  'POST /session/:id/prompt',
  'POST /session/:id/cancel',
  'GET /session/:id/events',
  'GET /session/:id/status',
  'GET /session/:id/transcript',
  'GET /session/:id/context',
  'GET /session/:id/export',
  'GET /session/:id/pending-prompts',
  'POST /session/:id/heartbeat',
  'PATCH /session/:id/metadata',
  'POST /session/:id/model',
  'POST /session/:id/load',
  'POST /session/:id/resume',
  'POST /session/:id/permission/:requestId',
  'POST /permission/:requestId',
  'GET /workspace/tools',
  'GET /file',
  'GET /file/bytes',
  'GET /stat',
  'GET /list',
  'GET /glob',
];

// 【補足】各操作に対応する TypeScript SDK のメソッド名。OpenAPI の拡張フィールド x-qwen-sdk-method が
// この値と一致し、かつ DaemonClient に実在することを検証する。
const SDK_METHOD_BY_OPERATION: Readonly<Record<string, string>> = {
  'GET /health': 'DaemonClient.health',
  'GET /capabilities': 'DaemonClient.capabilities',
  'POST /session': 'DaemonClient.createOrAttachSession',
  'DELETE /session/:id': 'DaemonClient.closeSession',
  'POST /session/:id/load': 'DaemonClient.loadSession',
  'POST /session/:id/resume': 'DaemonClient.resumeSession',
  'POST /session/:id/heartbeat': 'DaemonClient.heartbeat',
  'PATCH /session/:id/metadata': 'DaemonClient.updateSessionMetadata',
  'POST /session/:id/model': 'DaemonClient.setSessionModel',
  'GET /session/:id/status': 'DaemonClient.sessionStatus',
  'POST /session/:id/prompt': 'DaemonClient.promptNonBlocking',
  'POST /session/:id/cancel': 'DaemonClient.cancel',
  'GET /session/:id/events': 'DaemonClient.subscribeEvents',
  'GET /session/:id/transcript': 'DaemonClient.getSessionTranscriptPage',
  'GET /session/:id/context': 'DaemonClient.sessionContext',
  'GET /session/:id/export': 'DaemonClient.exportSession',
  'GET /session/:id/pending-prompts': 'DaemonClient.getPendingPrompts',
  'POST /session/:id/permission/:requestId':
    'DaemonClient.respondToSessionPermission',
  'POST /permission/:requestId': 'DaemonClient.respondToPermission',
  'GET /workspace/tools': 'DaemonClient.workspaceTools',
  'GET /file': 'DaemonClient.readWorkspaceFile',
  'GET /file/bytes': 'DaemonClient.readWorkspaceFileBytes',
  'GET /stat': 'DaemonClient.fileStat',
  'GET /list': 'DaemonClient.dirList',
  'GET /glob': 'DaemonClient.glob',
};

// 【補足】`as const` で配列を読み取り専用のリテラル型（'get' | 'post' | ...）として扱う。
// SCOPES は AGENTS.md のコードレビュー規約にあるルートの所有スコープ分類（process-global など）で、
// OpenAPI の x-qwen-scope がこのいずれかであることを要求する。
const HTTP_METHODS = ['get', 'post', 'patch', 'put', 'delete'] as const;
const REGISTERED_METHODS = new Set<string>([...HTTP_METHODS, 'all']);
const ROUTE_METHODS = '(GET|POST|PATCH|PUT|DELETE)';
const SCOPES = new Set([
  'process-global',
  'selected-runtime',
  'persisted-workspace',
  'live-session-owner',
  'legacy-primary',
]);
/** Media types the published document is allowed to claim. （公開文書が宣言してよいメディアタイプ） */
const CONTENT_TYPES = new Set([
  'application/json',
  'application/jsonl',
  'text/event-stream',
  'text/html',
  'text/markdown',
]);

// 【補足】テストで参照する範囲だけを型付けした OpenAPI の操作オブジェクト / 文書の最小定義。
// 'x-qwen-*' はこのプロジェクト独自の拡張フィールド（必要な capability、所有スコープ、安定度、対応 SDK メソッド）。
interface OpenApiOperation {
  operationId?: string;
  requestBody?: unknown;
  parameters?: Array<{
    name?: string;
    in?: string;
    schema?: { minimum?: number; maximum?: number };
  }>;
  responses?: Record<
    string,
    { description?: string; content?: Record<string, unknown> }
  >;
  security?: Array<Record<string, unknown>>;
  externalDocs?: { url?: string };
  'x-qwen-capability'?: string | null;
  'x-qwen-scope'?: string;
  'x-qwen-stability'?: string;
  'x-qwen-sdk-method'?: string;
}

interface OpenApiDocument {
  openapi?: string;
  servers?: Array<{ url?: string }>;
  paths?: Record<
    string,
    Partial<Record<(typeof HTTP_METHODS)[number], OpenApiOperation>>
  >;
  components?: {
    schemas?: Record<string, unknown>;
    securitySchemes?: Record<string, unknown>;
  };
}

/** The Route column of a guide table row. （ガイドの表の行から Route 列を取り出す） */
function routeCell(row: string): string {
  return row.split('|')[1] ?? '';
}

/** Table rows whose Route column names at least one backticked route. （Route 列にバッククォートで囲まれたルートを 1 つ以上含む表の行） */
function guideRouteRows(markdown: string): string[] {
  return markdown
    .split('\n')
    .filter(
      (line) =>
        line.startsWith('|') &&
        new RegExp('`' + ROUTE_METHODS + ' \\/').test(routeCell(line)),
    );
}

// 【補足】表の 1 行の Route 列から `GET /path` 形式の操作をすべて抜き出す（1 行に複数ある場合もある）。
// guideOperations() はガイド全体の表からそれらを集める。
function rowToOperations(row: string): string[] {
  const found: string[] = [];
  const cell = routeCell(row);
  for (const match of cell.matchAll(
    new RegExp('`' + ROUTE_METHODS + ' (\\/[^`]+)`', 'g'),
  )) {
    if (!match[1] || !match[2]) {
      continue;
    }
    found.push(`${match[1]} ${match[2]}`);
  }
  return found;
}

function guideOperations(source: string = GUIDE): string[] {
  return guideRouteRows(readFileSync(source, 'utf8')).flatMap(rowToOperations);
}

/** Collect every operation registered on an Express app or router. （Express の app / router に登録されたすべての操作を収集する） */
// 【補足】packages/cli/src/serve 配下の .ts（テスト以外）を再帰的に走査し、TypeScript コンパイラ API で
// 構文木（AST）を作って `app.get('/x', ...)` / `router.post('/y', ...)` のような呼び出しを探す。
// 第 1 引数が文字列リテラルのものだけを "METHOD /path" として集める（app.all や動的パスは対象外）。
// 正規表現での grep よりも、コメントや文字列中の偽陽性を避けられる。
function registeredOperations(): Set<string> {
  const found = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts') || entry.name.includes('.test.')) {
        continue;
      }
      const source = ts.createSourceFile(
        full,
        readFileSync(full, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
      );
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          ['app', 'router'].includes(node.expression.expression.text)
        ) {
          const method = node.expression.name.text;
          const target = node.arguments[0];
          if (
            REGISTERED_METHODS.has(method) &&
            target !== undefined &&
            ts.isStringLiteral(target) &&
            method !== 'all'
          ) {
            found.add(`${method.toUpperCase()} ${target.text}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  };
  walk(SERVE_DIR);
  return found;
}

// 【補足】OpenAPI の paths から "METHOD /path" → 操作オブジェクトの Map を作る。
// OpenAPI のパスパラメータ記法 {id} を Express 記法 :id に変換し、ガイドや実装と比較できる形にそろえる。
function openApiOperations(
  document: OpenApiDocument,
): Map<string, OpenApiOperation> {
  const found = new Map<string, OpenApiOperation>();
  for (const [openApiPath, pathItem] of Object.entries(document.paths ?? {})) {
    const expressPath = openApiPath.replace(/\{([^}]+)\}/g, ':$1');
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (operation) {
        found.set(`${method.toUpperCase()} ${expressPath}`, operation);
      }
    }
  }
  return found;
}

/**
 * GitHub heading slug, so anchor links can be checked. Matches github-slugger:
 * punctuation is dropped, but underscores survive and each space becomes one
 * hyphen (a run of spaces is not collapsed).
 *
 * 日本語
 * GitHub の見出しスラッグ（アンカー ID）を作り、アンカーリンクを検証できるようにする。github-slugger と同じ規則:
 * 記号は削除されるがアンダースコアは残り、空白は 1 つずつハイフンになる（連続した空白はまとめない）。
 * 【補足】例: "`GET /session/:id`" → "get-sessionid"。\p{L} などは Unicode の文字クラス（u フラグが必要）。
 */
function slug(heading: string): string {
  return heading
    .replace(/`/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\p{Pc}\- ]/gu, '')
    .trim()
    .replace(/ /g, '-');
}

/** Markdown headings outside fenced code blocks, where # starts a comment. （フェンス付きコードブロックの外にある Markdown 見出し。コードブロック内では # はコメントの開始なので除外する） */
// 【補足】``` または ~~~ のフェンスの開閉を状態（fence）として追跡し、同じ記号で閉じたときだけフェンスを抜ける。
function markdownHeadings(source: string): string[] {
  const headings: string[] = [];
  let fence: '`' | '~' | undefined;
  for (const line of readFileSync(source, 'utf8').split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]?.[0] as
      | '`'
      | '~'
      | undefined;
    if (marker) {
      if (fence === undefined) {
        fence = marker;
      } else if (marker === fence) {
        fence = undefined;
      }
      continue;
    }
    if (fence !== undefined) {
      continue;
    }
    const match = /^#{1,6} (.+)$/.exec(line);
    if (match) {
      headings.push(match[1]);
    }
  }
  return headings;
}

function protocolHeadings(): string[] {
  return markdownHeadings(PROTOCOL);
}

function protocolAnchors(): Set<string> {
  return new Set(protocolHeadings().map((heading) => slug(heading)));
}

// 【補足】OpenAPI 文書全体を再帰的にたどり、すべての "$ref" の値（例: '#/components/schemas/Session'）を集める。
function collectRefs(value: unknown, found: Set<string>): void {
  if (Array.isArray(value)) {
    value.forEach((entry) => collectRefs(entry, found));
    return;
  }
  if (typeof value !== 'object' || value === null) {
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key === '$ref' && typeof entry === 'string') {
      found.add(entry);
    } else {
      collectRefs(entry, found);
    }
  }
}

/** Resolve a JSON Pointer, so any in-document target is accepted. （JSON Pointer を解決し、文書内のどの参照先でも受け付けられるようにする） */
function resolveRef(
  document: OpenApiDocument,
  ref: string,
): Record<string, unknown> {
  let node: unknown = document;
  for (const step of ref.replace(/^#\//, '').split('/')) {
    node = (node as Record<string, unknown>)[step];
  }
  return node as Record<string, unknown>;
}

// 【補足】$ref が文書内（'#/' 始まり）で、実在する場所を指しているかを判定する。JSON Pointer の
// エスケープ（~1 → '/', ~0 → '~'）も解釈する。外部ファイル参照は false（＝不正）とみなす。
function resolvesPointer(document: unknown, ref: string): boolean {
  if (!ref.startsWith('#/')) {
    return false;
  }
  const target = ref
    .slice(2)
    .split('/')
    .reduce<unknown>((node, token) => {
      if (typeof node !== 'object' || node === null) {
        return undefined;
      }
      return (node as Record<string, unknown>)[
        token.replace(/~1/g, '/').replace(/~0/g, '~')
      ];
    }, document);
  return target !== undefined;
}

/** Every member the client exposes, including inherited accessors. （クライアントが公開するすべてのメンバー。継承したアクセサーも含む） */
// 【補足】プロトタイプチェーン（JavaScript の継承の仕組み。Java のスーパークラス階層に相当）を
// Object.prototype の手前までさかのぼり、各段のプロパティ名を集める。
function sdkMethods(root: object = DaemonClient.prototype): Set<string> {
  const names = new Set<string>();
  for (
    let proto: object | null = root;
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    Object.getOwnPropertyNames(proto)
      .filter((name) => name !== 'constructor')
      .forEach((name) => names.add(name));
  }
  return names;
}

describe('REST integration documentation contract', () => {
  // 【補足】3 者の一致を確認する: (1) ガイドの表に載る操作 = GUIDE_OPERATIONS、(2) ルートを含むはずの表の行で
  // 操作を読み取れない行がない、(3) GUIDE_OPERATIONS はすべて実装に登録済み、(4) OpenAPI の操作集合 = GUIDE_OPERATIONS。
  it('keeps the guide, OpenAPI document, and daemon registrations aligned', () => {
    const expected = [...GUIDE_OPERATIONS].sort();
    expect(guideOperations().sort()).toEqual(expected);

    const routeRows = guideRouteRows(readFileSync(GUIDE, 'utf8'));
    expect(
      routeRows.filter((row) => rowToOperations(row).length === 0),
    ).toEqual([]);

    const registered = registeredOperations();
    expect(GUIDE_OPERATIONS.filter((entry) => !registered.has(entry))).toEqual(
      [],
    );

    const openApi = JSON.parse(
      readFileSync(OPENAPI, 'utf8'),
    ) as OpenApiDocument;
    expect([...openApiOperations(openApi).keys()].sort()).toEqual(expected);
  });

  // 【補足】ガイドの各操作が、プロトコル文書の「その操作専用の見出し」へリンクしていることを確認する。
  // 操作名で始まる見出しがちょうど 1 つあり、リンク先が './qwen-serve-protocol.md#<その見出しのスラッグ>' であること。
  it('links every guide operation to its own protocol section', () => {
    const guide = readFileSync(GUIDE, 'utf8');
    const links = guideRouteRows(guide).flatMap((row) => [
      ...routeCell(row).matchAll(/\[`([^`]+)`\]\(([^)\s]+)\)/g),
    ]);
    expect(
      links.length,
      'guide operation links must not be empty',
    ).toBeGreaterThan(0);
    expect(links.map((link) => link[1]).sort()).toEqual(
      [...GUIDE_OPERATIONS].sort(),
    );

    const headings = protocolHeadings();
    const routePattern = new RegExp('^' + ROUTE_METHODS + ' /[^`]+$');
    const routeLinks = [...guide.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)];
    for (const link of routeLinks) {
      const operation = link[1].replace(/^`([^`]+)`$/, '$1');
      if (!routePattern.test(operation)) {
        continue;
      }
      const ownHeadings = headings.filter((heading) =>
        heading.startsWith(`\`${operation}\``),
      );
      expect(
        ownHeadings,
        `${operation} must have exactly one heading in qwen-serve-protocol.md`,
      ).toHaveLength(1);
      expect(link[2]).toBe(`./qwen-serve-protocol.md#${slug(ownHeadings[0])}`);
    }
  });

  // 【補足】OpenAPI 文書が単体で完結した契約になっていることを確認する。各操作について:
  // - operationId があり一意、x-qwen-capability が null か登録済み capability、x-qwen-scope が既知のスコープ、
  //   安定度が stable、x-qwen-sdk-method が対応表どおりで SDK に実在する
  // - externalDocs.url が公開ドキュメントサイト上の該当見出しを指す
  // - security 要件があり、参照するスキームが components.securitySchemes に定義済み
  // - 2xx 応答があり、本文を持つもの（204/205 以外）は許可されたメディアタイプのみを宣言する
  // 加えて、個別の重要な仕様（SSE は text/event-stream、export の 4 形式、セッション削除の 404/409 の区別、
  // displayName や URL の正規表現が改行を拒否すること＝ヘッダー/ログインジェクション対策）と、
  // すべての $ref が解決可能であることも確認する。
  it('keeps the OpenAPI contract self-describing', () => {
    const openApi = JSON.parse(
      readFileSync(OPENAPI, 'utf8'),
    ) as OpenApiDocument;
    expect(openApi.openapi).toBe('3.1.0');
    const protocol = protocolHeadings();
    const capabilities = new Set(Object.keys(SERVE_CAPABILITY_REGISTRY));
    const schemes = new Set(
      Object.keys(openApi.components?.securitySchemes ?? {}),
    );
    const methods = sdkMethods();
    const operationIds: string[] = [];
    for (const [name, operation] of openApiOperations(openApi)) {
      const operationId = operation.operationId;
      expect(operationId).toBeTruthy();
      if (operationId) {
        operationIds.push(operationId);
      }
      expect(operation).toHaveProperty('x-qwen-capability');
      const capability = operation['x-qwen-capability'];
      expect(
        capability === null || capabilities.has(capability as string),
      ).toBe(true);
      expect(SCOPES.has(operation['x-qwen-scope'] as string)).toBe(true);
      expect(operation['x-qwen-stability']).toBe('stable');
      expect(operation['x-qwen-sdk-method']).toBe(
        SDK_METHOD_BY_OPERATION[name],
      );
      expect(
        methods.has(
          (operation['x-qwen-sdk-method'] ?? '').replace(/^DaemonClient\./, ''),
        ),
      ).toBe(true);
      const ownHeadings = protocol.filter((heading) =>
        heading.startsWith(`\`${name}\``),
      );
      expect(ownHeadings).toHaveLength(1);
      expect(operation.externalDocs?.url).toBe(
        `https://qwenlm.github.io/qwen-code-docs/en/developers/qwen-serve-protocol/#${slug(ownHeadings[0])}`,
      );
      const security = operation.security ?? [];
      expect(security.length).toBeGreaterThan(0);
      for (const requirement of security) {
        const names = Object.keys(requirement);
        expect(names.length).toBeGreaterThan(0);
        for (const name of names) {
          expect(schemes.has(name)).toBe(true);
        }
      }
      const successful = Object.entries(operation.responses ?? {}).filter(
        ([code]) => /^2\d\d$/.test(code),
      );
      expect(successful.length).toBeGreaterThan(0);
      for (const [code, response] of successful) {
        if (code === '204' || code === '205') {
          continue;
        }
        const mediaTypes = Object.keys(response.content ?? {});
        expect(mediaTypes.length).toBeGreaterThan(0);
        expect(mediaTypes.every((type) => CONTENT_TYPES.has(type))).toBe(true);
      }
    }
    expect(new Set(operationIds).size).toBe(operationIds.length);
    expect(
      Object.keys(
        openApi.paths?.['/session/{id}/events']?.get?.responses?.['200']
          ?.content ?? {},
      ),
    ).toEqual(['text/event-stream']);
    expect(
      Object.keys(
        openApi.paths?.['/session/{id}/export']?.get?.responses?.['200']
          ?.content ?? {},
      ).sort(),
    ).toEqual([
      'application/json',
      'application/jsonl',
      'text/html',
      'text/markdown',
    ]);
    const closeResponses =
      openApi.paths?.['/session/{id}']?.delete?.responses ?? {};
    expect(closeResponses['404']?.description).toContain('session_closing');
    expect(closeResponses['409']?.description).toContain('live_session_active');
    expect(closeResponses['409']?.description).not.toContain('session_closing');

    const schemas = openApi.components?.schemas ?? {};
    const metadataProperties = (
      schemas['SessionMetadataRequest'] as {
        properties?: Record<string, { pattern?: string }>;
      }
    ).properties;
    const displayNamePattern = metadataProperties?.['displayName']?.pattern;
    expect(displayNamePattern).toBeTruthy();
    expect(new RegExp(displayNamePattern as string).test('bad\nname')).toBe(
      false,
    );
    for (const schemaName of ['SessionPrInput', 'SessionPr', 'SessionIssue']) {
      const urlPattern = (
        schemas[schemaName] as {
          properties?: Record<string, { pattern?: string }>;
        }
      ).properties?.['url']?.pattern;
      expect(urlPattern).toBeTruthy();
      expect(
        new RegExp(urlPattern as string).test('https://example.com\n'),
      ).toBe(false);
    }

    const refs = new Set<string>();
    collectRefs(openApi, refs);
    expect([...refs].filter((ref) => !resolvesPointer(openApi, ref))).toEqual(
      [],
    );
  });

  // 【補足】リファレンス索引（daemon-rest-api-reference.md）の各行（`| [\`METHOD /path\`](...)` で始まる行）が
  // OpenAPI の操作と 1 対 1 に対応し、リンク先アンカー・capability・scope・SDK メソッドの各列が
  // OpenAPI の値と一致することを確認する。capability が null の場合は「—」と表記する規約。
  it('keeps the published reference index in step with the OpenAPI document', () => {
    const openApi = JSON.parse(
      readFileSync(OPENAPI, 'utf8'),
    ) as OpenApiDocument;
    const operations = openApiOperations(openApi);
    const anchors = protocolAnchors();
    const rows = readFileSync(REFERENCE, 'utf8')
      .split('\n')
      .filter((line) => /^\| \[`/.test(line));
    expect(rows.length).toBe(operations.size);
    const seen = new Set<string>();
    for (const row of rows) {
      const cells = row.split('|').map((cell) => cell.trim());
      const link = cells[1]?.match(
        /^\[`([^`]+)`\]\(\.\/qwen-serve-protocol\.md#([a-z0-9_-]+)\)$/,
      );
      expect(link).toBeTruthy();
      if (!link) {
        continue;
      }
      const operation = operations.get(link[1]);
      expect(operation).toBeTruthy();
      if (!operation) {
        continue;
      }
      seen.add(link[1]);
      expect(anchors.has(link[2])).toBe(true);
      expect(link[2]).toBe(
        operation.externalDocs?.url?.match(
          /qwen-serve-protocol\/#([a-z0-9_-]+)$/,
        )?.[1],
      );
      const capability = operation['x-qwen-capability'];
      expect(cells[2]).toBe(capability === null ? '—' : `\`${capability}\``);
      expect(cells[3]).toBe(`\`${operation['x-qwen-scope']}\``);
      expect(cells[4]).toBe(`\`${operation['x-qwen-sdk-method']}\``);
    }
    expect([...operations.keys()].filter((key) => !seen.has(key))).toEqual([]);
  });

  it('pins the grouped reference rows to registered capabilities and SDK methods', () => {
    // The grouped "Additional documented APIs" rows begin with an Area name
    // rather than a link, so the OpenAPI row check above never sees them.
    // まとめて記載された「Additional documented APIs」の行はリンクではなく Area 名で始まるため、
    // 上の OpenAPI 行チェックでは一切検査されない。それをこのテストで補う。
    // 【補足】各行の「Capability and scope」列のバッククォート語が登録済み capability であること、
    // 「TypeScript SDK」列のメソッドが DaemonClient / WorkspaceDaemonClient に実在することを確認する。
    const capabilities = new Set(Object.keys(SERVE_CAPABILITY_REGISTRY));
    const sdkMethodSets = {
      DaemonClient: sdkMethods(DaemonClient.prototype),
      WorkspaceDaemonClient: sdkMethods(WorkspaceDaemonClient.prototype),
    };
    const lines = readFileSync(REFERENCE, 'utf8').split('\n');
    // Header-derived column indices make a column insert or reorder fail
    // loudly instead of silently emptying both assertion loops.
    // 列番号をヘッダーから求めることで、列の追加や並べ替えがあったときに、両方の検証ループが
    // 黙って空回りするのではなく、はっきり失敗するようにする。
    const headerIndex = lines.findIndex((line) => /^\| Area\s*\|/.test(line));
    const headerCells = (lines[headerIndex] ?? '')
      .split('|')
      .map((cell) => cell.trim());
    const capabilityColumn = headerCells.indexOf('Capability and scope');
    const sdkColumn = headerCells.indexOf('TypeScript SDK');
    expect(
      capabilityColumn,
      'grouped table must have a "Capability and scope" column',
    ).toBeGreaterThanOrEqual(0);
    expect(
      sdkColumn,
      'grouped table must have a "TypeScript SDK" column',
    ).toBeGreaterThanOrEqual(0);
    // Rows come from the body of that one table rather than a document-wide
    // line shape, so a row the shape heuristic would skip is still checked
    // and another table's rows are never read at these columns.
    // 行は文書全体の行の形ではなく、その 1 つの表の本体から取り出す。これにより、形のヒューリスティックでは
    // 漏れる行も検査され、別の表の行をこの列番号で読んでしまうこともない。
    // 【補足】headerIndex + 2 は「ヘッダー行」と「区切り行（|---|）」を飛ばした最初のデータ行。
    const rows: string[] = [];
    for (const line of lines.slice(headerIndex + 2)) {
      if (!line.startsWith('|')) {
        break;
      }
      rows.push(line);
    }
    expect(rows.length).toBeGreaterThan(0);
    // Deriving the qualifier alternation from sdkMethodSets keeps a third
    // client class from silently going un-asserted.
    // 修飾子の選択肢（DaemonClient|WorkspaceDaemonClient）を sdkMethodSets から生成することで、
    // 3 つ目のクライアントクラスが追加されても検証から黙って漏れることを防ぐ。
    // 【補足】正規表現は `Class.method` または `method` のバッククォート語にマッチし、
    // グループ 1 がクラス名（省略可）、グループ 2 がメソッド名。backtickSpans は全バッククォート語の数え上げ用。
    const sdkToken = new RegExp(
      `\`(?:(${Object.keys(sdkMethodSets).join('|')})\\.)?([A-Za-z0-9_]+)\``,
      'g',
    );
    const backtickSpans = /`[^`]*`/g;
    for (const row of rows) {
      const cells = row.split('|').map((cell) => cell.trim());
      const area = cells[1];
      expect(
        cells.length,
        `${area}: grouped row must have ${headerCells.length} columns`,
      ).toBe(headerCells.length);
      const capabilityCell = cells[capabilityColumn] ?? '';
      let capabilityMatched = 0;
      for (const match of capabilityCell.matchAll(/`([a-z][a-z0-9_]*)`/g)) {
        capabilityMatched += 1;
        expect(
          capabilities.has(match[1]),
          `${area}: \`${match[1]}\` is not a registered serve capability`,
        ).toBe(true);
      }
      expect(
        capabilityMatched,
        `${area}: row must name at least one backticked capability`,
      ).toBeGreaterThan(0);
      expect(
        capabilityMatched,
        `${area}: capability cell has backticked spans this test cannot read`,
      ).toBe([...capabilityCell.matchAll(backtickSpans)].length);
      // A bare method name continues the class the cell last qualified; one
      // cell can switch classes mid-way. A bare name that exists on more
      // than one client routes differently per client, so it must always be
      // qualified.
      // 修飾なしのメソッド名は、そのセル内で直前に修飾されたクラスの続きとみなす。1 つのセルの途中で
      // クラスが切り替わることもある。複数のクライアントに同名で存在するメソッドはクライアントごとに
      // ルーティング先が異なるので、常に修飾しなければならない。
      let sdkClass: keyof typeof sdkMethodSets | undefined;
      const sdkCell = cells[sdkColumn] ?? '';
      // A conditional route without a typed SDK method is available via HTTP.
      // 型付き SDK メソッドを持たない条件付きルートは、HTTP で直接利用できる（'Raw REST' と表記）。
      if (sdkCell === 'Raw REST') continue;
      let sdkMatched = 0;
      for (const match of sdkCell.matchAll(sdkToken)) {
        const [, className, method] = match;
        if (className) {
          sdkClass = className as keyof typeof sdkMethodSets;
        } else {
          expect(
            sdkClass,
            `${area}: \`${method}\` must follow a class-qualified SDK method`,
          ).toBeDefined();
          const owners = Object.values(sdkMethodSets).filter((methods) =>
            methods.has(method),
          ).length;
          expect(
            owners,
            `${area}: \`${method}\` exists on more than one SDK client and must be qualified`,
          ).toBeLessThanOrEqual(1);
        }
        sdkMatched += 1;
        if (sdkClass) {
          expect(
            sdkMethodSets[sdkClass].has(method),
            `${area}: \`${method}\` is not an SDK method`,
          ).toBe(true);
        }
      }
      expect(
        sdkMatched,
        `${area}: row must name at least one backticked SDK method`,
      ).toBeGreaterThan(0);
      expect(
        sdkMatched,
        `${area}: SDK cell has backticked spans this test cannot read`,
      ).toBe([...sdkCell.matchAll(backtickSpans)].length);
    }
  });

  // 【補足】逆方向の確認: プロトコル文書の見出しに現れるすべての操作が、リファレンス索引からリンクされていること。
  // さらに各リンクのアンカーが、その操作を含むただ 1 つの見出しのスラッグと一致すること。
  it('indexes every operation with a dedicated protocol section', () => {
    const headings = protocolHeadings();
    const operationPattern = /`((?:GET|POST|PATCH|PUT|DELETE) \/[^`]+)`/g;
    const expected = headings.flatMap((heading) =>
      [...heading.matchAll(operationPattern)].map((match) => match[1]),
    );
    const links = [
      ...readFileSync(REFERENCE, 'utf8').matchAll(
        /\[`((?:GET|POST|PATCH|PUT|DELETE) \/[^`]+)`\]\(\.\/qwen-serve-protocol\.md#([a-z0-9_-]+)\)/g,
      ),
    ];
    expect(links.map((link) => link[1]).sort()).toEqual(expected.sort());

    for (const link of links) {
      const ownHeadings = headings.filter((heading) =>
        [...heading.matchAll(operationPattern)].some(
          (match) => match[1] === link[1],
        ),
      );
      expect(ownHeadings).toHaveLength(1);
      expect(link[2]).toBe(slug(ownHeadings[0]));
    }
  });

  // 【補足】クイックスタート文書が対象 SDK バージョンを明記し、そのバージョンでの npm install 手順を載せ、
  // セッションのライフサイクル（load / resume / status / transcript）の SDK 呼び出し例を含むことを確認する。
  it('keeps the quickstart versioned and lifecycle-complete', () => {
    const quickstart = readFileSync(QUICKSTART, 'utf8');
    const sdkVersion = quickstart.match(
      /targets Qwen Code `v\d+\.\d+\.\d+` and\s+`@qwen-code\/sdk@(\d+\.\d+\.\d+)`/,
    )?.[1];
    expect(sdkVersion).toBeTruthy();
    expect(quickstart).toContain(`npm install @qwen-code/sdk@${sdkVersion}`);
    for (const method of [
      'loadSession',
      'resumeSession',
      'sessionStatus',
      'getSessionTranscriptPage',
    ]) {
      expect(quickstart).toContain(`client.${method}(`);
    }
  });

  // 【補足】ガイド内のリンク切れ検出: 相対パスの .md リンク先ファイルが実在し、#アンカー付きならその見出しが
  // 実在すること。GitHub の main ブランチを指すリンク（blob/tree）も、リポジトリ内に該当パスがあることを確認する。
  it('links only to documentation files and protocol anchors that exist', () => {
    const guide = readFileSync(GUIDE, 'utf8');
    const targets = [
      ...guide.matchAll(/\]\((\.\.?\/[^)#\s]+\.md)(?:#([^)]*))?\)/g),
    ].map((match) => ({ file: match[1], fragment: match[2] }));
    expect(targets.length).toBeGreaterThan(0);
    expect(
      targets.filter(
        ({ file }) => !existsSync(path.resolve(path.dirname(GUIDE), file)),
      ),
    ).toEqual([]);
    expect(
      targets.filter(({ file, fragment }) => {
        const target = path.resolve(path.dirname(GUIDE), file);
        return (
          fragment !== undefined &&
          existsSync(target) &&
          !new Set(markdownHeadings(target).map(slug)).has(fragment)
        );
      }),
    ).toEqual([]);

    const repoLinks = [
      ...guide.matchAll(
        /\]\((https:\/\/github\.com\/QwenLM\/qwen-code\/(?:blob|tree)\/main\/[^#)\s]+)(?:#[^)]*)?\)/g,
      ),
    ].map((match) => match[1].replace(/^.*\/main\//, ''));
    expect(repoLinks.length).toBeGreaterThan(0);
    expect(
      repoLinks.filter((target) => !existsSync(path.join(REPO_ROOT, target))),
    ).toEqual([]);
  });

  // 【補足】ガイドの「Minimal flow」節にある curl コマンド 5 つがすべて $DAEMON_URL/ を使うこと、
  // ガイド内の bash ブロックに現れるホストや http:// オリジンが OpenAPI の servers[0].url と同一であることを確認する
  // （コピー＆ペーストした例が別のホスト・ポートを指してしまう不整合を防ぐ）。
  it('points every guide flow command at the published server', () => {
    const guide = readFileSync(GUIDE, 'utf8');
    const minimalFlow = guide.match(
      /## Minimal flow\n([\s\S]*?)\n## Operations/,
    )?.[1];
    expect(minimalFlow).toBeTruthy();
    const flowCommands = [
      ...(minimalFlow ?? '').matchAll(/```bash\n([\s\S]*?)```/g),
    ]
      .map((match) => match[1])
      .filter((block) => /\bcurl\s+-/.test(block));
    expect(flowCommands).toHaveLength(5);
    expect(
      flowCommands.filter((command) => !command.includes('$DAEMON_URL/')),
    ).toEqual([]);
    const openApi = JSON.parse(
      readFileSync(OPENAPI, 'utf8'),
    ) as OpenApiDocument;
    const published = new URL(openApi.servers?.[0]?.url ?? '').host;
    const hosts = [...guide.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap(
      (fence) =>
        [...fence[1].matchAll(/https?:\/\/([^/\s'"]+)/g)].map(
          (match) => match[1],
        ),
    );
    expect(hosts.length).toBeGreaterThan(0);
    expect([...new Set(hosts)].filter((host) => host !== published)).toEqual(
      [],
    );
    const origins = new Set(
      [...guide.matchAll(/http:\/\/[^/\s"')`\],;]+/g)].map((match) =>
        match[0].replace(/\.$/, ''),
      ),
    );
    expect(
      [...origins].filter((origin) => origin !== openApi.servers?.[0]?.url),
    ).toEqual([]);
  });

  // 【補足】MCP ブリッジ（packages/sdk-typescript/src/daemon-mcp/serve-bridge/bin.ts）のソースから
  // process.env['X'] で読む環境変数を正規表現で抽出し、ガイドがそのすべてを記載していること、
  // かつ MCP 節の設定例（JSON ブロック）がブリッジの読まない変数を含まないことを確認する。
  it('documents exactly the environment variables the MCP bridge reads', () => {
    const bridgeBin = readFileSync(
      path.join(
        REPO_ROOT,
        'packages/sdk-typescript/src/daemon-mcp/serve-bridge/bin.ts',
      ),
      'utf8',
    );
    const bridgeVars = [
      ...new Set(
        [...bridgeBin.matchAll(/process\.env\['([A-Z0-9_]+)'\]/g)].map(
          (match) => match[1],
        ),
      ),
    ];
    expect(bridgeVars.length).toBeGreaterThan(0);

    const guide = readFileSync(GUIDE, 'utf8');
    expect(bridgeVars.filter((name) => !guide.includes(`\`${name}\``))).toEqual(
      [],
    );

    // The copy-pasteable env block must not name a variable the bridge never
    // reads.
    // コピー＆ペースト用の env ブロックには、ブリッジが読まない変数を書いてはならない。
    const mcpSection = guide.slice(
      guide.indexOf('### Drive the daemon through MCP'),
      guide.indexOf('### Embed the Web Shell'),
    );
    const documentedVars = [
      ...(mcpSection.match(/```json\n([\s\S]*?)```/)?.[1] ?? '').matchAll(
        /"([A-Z0-9_]+)":/g,
      ),
    ].map((match) => match[1]);
    expect(documentedVars.length).toBeGreaterThan(0);
    expect(documentedVars.filter((name) => !bridgeVars.includes(name))).toEqual(
      [],
    );
  });

  // 【補足】GUIDE_OPERATIONS のすべてに、`METHOD /path` で始まるプロトコル文書の見出しがあることを確認する。
  it('gives every supported operation a dedicated protocol heading', () => {
    const headings = new Set(
      protocolHeadings().flatMap((heading) => {
        const match = /^`(GET|POST|PATCH|PUT|DELETE) ([^`]+)`/.exec(heading);
        return match ? [`${match[1]} ${match[2]}`] : [];
      }),
    );
    expect(GUIDE_OPERATIONS.filter((entry) => !headings.has(entry))).toEqual(
      [],
    );
  });

  // 【補足】セッション作成時の起動設定（startupConfig: モデルサービス ID や推論強度 reasoningEffort）の
  // スキーマを検証する。要求スキーマは additionalProperties: false（未知のプロパティを拒否）であること、
  // reasoningEffort の enum が core の REASONING_EFFORT_TIERS と一致すること、応答 Session に適用結果
  // （startupConfigApplied）があり、POST /session が 422 を宣言し、3 つの文書が 'session_startup_config' に言及することを確認する。
  it('publishes startup request and acknowledgment schemas without opening unknown properties', () => {
    const api = JSON.parse(readFileSync(OPENAPI, 'utf8')) as OpenApiDocument;
    const schemas = api.components?.schemas ?? {};
    for (const name of [
      'CreateSessionRequest',
      'CreateStandaloneSessionRequest',
    ]) {
      expect(schemas[name]).toMatchObject({
        additionalProperties: false,
        properties: {
          startupConfig: { $ref: '#/components/schemas/SessionStartupConfig' },
        },
      });
    }
    expect(schemas['SessionStartupConfig']).toMatchObject({
      required: ['modelServiceId'],
      additionalProperties: false,
      properties: {
        modelServiceId: { maxLength: 256 },
        reasoningEffort: {
          enum: ['none', 'default', ...REASONING_EFFORT_TIERS],
        },
      },
    });
    // The published enum must cover every approval mode the standalone
    // route's parseApprovalMode accepts — a narrower list certifies a
    // request set the daemon implements but generated clients refuse.
    // 公開する enum は、スタンドアロン作成ルートの parseApprovalMode が受け付けるすべての承認モードを
    // 網羅しなければならない。範囲が狭いと、デーモンは実装しているのに（OpenAPI から）生成したクライアントが
    // 拒否してしまうリクエストを正式なものとして認めることになる。
    const standalone = schemas['CreateStandaloneSessionRequest'] as {
      properties?: Record<string, { enum?: string[] }>;
    };
    expect(standalone.properties?.['approvalMode']?.enum).toEqual([
      ...APPROVAL_MODES,
    ]);
    expect(schemas['Session']).toMatchObject({
      properties: {
        startupConfigApplied: {
          $ref: '#/components/schemas/SessionStartupConfigApplied',
        },
      },
    });
    expect(api.paths?.['/session']?.post?.responses).toHaveProperty('422');
    for (const filename of [PROTOCOL, REFERENCE, GUIDE]) {
      expect(readFileSync(filename, 'utf8')).toContain(
        'session_startup_config',
      );
    }
  });

  // 【補足】セッション復元系（/load と /resume）の要求スキーマのフィールド集合が、実装側の定義
  // （routes/restore-request-fields.ts の RESTORE_*_REQUEST_FIELDS）と一致することを確認する。
  // resume には load 専用フィールドが含まれないこと、compactedReplayMode / eventDetailMode が
  // 'full' | 'summary'（既定 'full'）であること、履歴ページサイズと transcript の limit の上限が
  // core の SESSION_TRANSCRIPT_MAX_LIMIT と一致することも確認する。
  it('publishes the resume request schema without the load-only fields', () => {
    const openApi = JSON.parse(
      readFileSync(OPENAPI, 'utf8'),
    ) as OpenApiDocument;
    const requestFields = (
      operation: OpenApiOperation | undefined,
    ): string[] => {
      const ref = (
        operation?.requestBody as
          | { content?: Record<string, { schema?: { $ref?: string } }> }
          | undefined
      )?.content?.['application/json']?.schema?.$ref;
      expect(ref).toBeTruthy();
      const schema = resolveRef(openApi, ref as string);
      return Object.keys(
        (schema['properties'] ?? {}) as Record<string, unknown>,
      ).sort();
    };
    // Field lists come from the runtime-owned definition, not a second
    // hardcoded literal, so the published schema cannot drift from what the
    // handler parses.
    // フィールド一覧はもう 1 つのハードコードされたリテラルではなく、ランタイムが持つ定義から取得する。
    // これにより、公開スキーマがハンドラーの解析内容からずれることがない。
    expect(
      requestFields(openApi.paths?.['/session/{id}/resume']?.post),
    ).toEqual(RESTORE_RESUME_REQUEST_FIELDS);
    const loadPost = openApi.paths?.['/session/{id}/load']?.post;
    expect(requestFields(loadPost)).toEqual(RESTORE_LOAD_REQUEST_FIELDS);
    const loadSchema = resolveRef(
      openApi,
      (
        loadPost?.requestBody as
          | { content?: Record<string, { schema?: { $ref?: string } }> }
          | undefined
      )?.content?.['application/json']?.schema?.$ref as string,
    ) as { properties?: Record<string, { maximum?: number }> };
    const schemas = openApi.components?.schemas ?? {};
    for (const [schemaName, field] of [
      ['RestoreSessionRequest', 'compactedReplayMode'],
      ['PromptRequest', 'eventDetailMode'],
    ]) {
      expect(schemas[schemaName!]).toMatchObject({
        properties: {
          [field!]: {
            type: 'string',
            enum: ['full', 'summary'],
            default: 'full',
          },
        },
      });
    }
    expect(
      openApi.paths?.['/session/{id}/transcript']?.get?.parameters,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          in: 'query',
          name: 'compactedReplayMode',
          schema: {
            type: 'string',
            enum: ['full', 'summary'],
            default: 'full',
          },
        }),
      ]),
    );
    expect(loadSchema.properties?.['historyPageSize']?.maximum).toBe(
      SESSION_TRANSCRIPT_MAX_LIMIT,
    );
    const transcriptLimit = (
      openApi.paths?.['/session/{id}/transcript']?.get?.parameters ?? []
    ).find(
      (parameter) => parameter.in === 'query' && parameter.name === 'limit',
    );
    expect(transcriptLimit?.schema?.maximum).toBe(SESSION_TRANSCRIPT_MAX_LIMIT);
  });

  // 【補足】複数ワークスペースへの一括操作の上限値（件数・セレクター長・メンバーのバイト数）が、
  // workspace-route-runtime.ts の定数どおりにプロトコル文書の本文に書かれていることを確認する。
  it('publishes the runtime-owned batch bounds in the protocol prose', () => {
    const protocol = readFileSync(PROTOCOL, 'utf8');
    expect(protocol).toContain(
      `1–${MAX_BATCH_WORKSPACES} explicitly selected registered workspaces`,
    );
    expect(protocol).toContain(`more than ${MAX_BATCH_WORKSPACES} selectors`);
    expect(protocol).toContain(`longer than ${MAX_SELECTOR_CHARS} characters`);
    expect(protocol).toContain(`exceeding ${MAX_MEMBER_BYTES / 1024} KiB`);
  });

  // 【補足】registeredOperations() の AST 抽出が壊れていないことの健全性チェック。登録方法の変更などで
  // 抽出数が激減すると、上の「実装に登録済み」チェックが空振りで通ってしまうため、100 件超を要求する。
  it('still sees the bulk of the route surface', () => {
    expect(registeredOperations().size).toBeGreaterThan(100);
  });
});
