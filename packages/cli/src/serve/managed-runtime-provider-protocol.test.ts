/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-provider-protocol.ts（Managed Runtime の
// provider-control ルート `managed-runtime-provider/1` のリクエスト／レスポンス検証と、結果を通信サイズ上限に
// 収める縮小処理 fitManagedRuntimeProviderResult()）の単体テスト。
// 検証の柱:
//   1. 共有フィクスチャ（contracts/managed-runtime-provider-v1.fixtures.json）を TypeScript 側でも解釈し、
//      Java 側ブローカー（packages/managed-agent-server/verification の ProviderRuntimeTransportTest.java）と
//      同じ「受理／拒否」判定になることを保証する（言語をまたいだ契約テスト）。
//   2. セッション ID・操作（operation）・結果（result）の許可リスト方式の厳格な検証。
//   3. fitManagedRuntimeProviderResult() が、進捗の削除 → テキストの先頭末尾切り詰め → 表示/フックの削除 →
//      スタブ化、の順で結果を予算内に収めること、メディア（画像）は勝手に縮めないこと。
// 本番での呼び出し元: managed-runtime-provider-worker.ts（ワーカー側ルート）と hosted-workspace-broker.ts（ブローカー側）。
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  MANAGED_RUNTIME_PROVIDER_PROTOCOL,
  MAX_PROVIDER_INLINE_MEDIA_BASE64_BYTES,
  MAX_PROVIDER_MEDIA_RESULT_BYTES,
  ManagedRuntimeProviderProtocolError,
  MANAGED_RUNTIME_PROVIDER_ROUTE,
  MANAGED_WORKSPACE_CONTEXT_FILE_CHARS,
  fitManagedRuntimeProviderResult,
  managedRuntimeProviderLimit,
  parseManagedRuntimeProviderOperation,
  parseManagedRuntimeProviderRequest,
  parseManagedRuntimeProviderResult,
  type ManagedRuntimeProviderOperation,
  type ManagedRuntimeProviderSession,
} from './managed-runtime-provider-protocol.js';

// 【補足】共有フィクスチャ（JSON）を読み込む。`new URL('./...', import.meta.url)` は ESM で
// 「このテストファイルからの相対パス」を得る定番の書き方（CommonJS の __dirname に相当）。
// 各ケースは { name, valid, request } の形で、valid=true なら受理、false なら拒否されるべきリクエスト。
const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-runtime-provider-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  protocol: string;
  cases: Array<{
    name: string;
    valid: boolean;
    request: { operation?: { kind?: unknown; outcome?: unknown } };
  }>;
};
// 【補足】テスト共通のセッションエンベロープ。harnessSessionId（会話側）と runtimeSessionId（ランタイム側）は
// わざと異なる値にしてあり、取り違えたときに「Session identity conflicts」で拒否されることを検証できるようにする。
const session: ManagedRuntimeProviderSession = {
  harnessSessionId: '550e8400-e29b-41d4-a716-446655440301',
  runtimeSessionId: '550e8400-e29b-41d4-a716-446655440302',
  turnKind: 'bootstrap',
};
// 【補足】ツール呼び出しの識別情報（identity）。sessionId は runtimeSessionId と一致させる必要がある。
// reference は identity に invocationId と引数ダイジェスト（argsDigest）を足した「準備済み呼び出しへの参照」で、
// confirm / execute / status などの後続操作で使う。
const identity = {
  sessionId: session.runtimeSessionId,
  promptId: 'turn-1',
  callId: 'call-1',
  capabilityDigest: 'a'.repeat(64),
  policyRevision: 'policy-1',
};
const reference = {
  ...identity,
  invocationId: 'invocation-1',
  argsDigest: managedToolDigest({ file_path: 'note.txt' }),
};

// 【補足】値の JSON を SHA-256 でハッシュ化するテスト用ヘルパー。縮小処理の前後で
// ツール結果（特にメディア）が「1 バイトも変わっていない」ことを比較するために使う。
function resultDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// 【補足】プロトコル `managed-runtime-provider/1` の検証関数群（リクエスト・操作・結果のパースと縮小処理）のテスト。
describe('managed-runtime-provider/1', () => {
  // 【補足】共有フィクスチャの各ケースを 1 テストとして実行する（`$name` はケースの name に置換される）。
  // 受理すべきものは入力と同じ値が返ること、拒否すべきものは例外になることを確認する。
  // Java 側も同じ JSON を読むため、ここが通れば両言語の検証ルールが一致していると言える。
  it.each(fixtures.cases)('$name', ({ valid, request }) => {
    if (valid)
      expect(parseManagedRuntimeProviderRequest(request)).toEqual(request);
    else expect(() => parseManagedRuntimeProviderRequest(request)).toThrow();
  });

  // 【補足】フィクスチャファイル自体の形（トップレベルキーとケースのキー構成）を固定するテスト。
  // 誰かがキーを追加・改名すると、片方の言語だけ読めなくなる事故を防ぐ。
  it('pins the shared corpus to this protocol and one case shape', () => {
    // Both languages read the corpus by these literal keys.
    // 両言語ともこのリテラルのキー名でフィクスチャ（コーパス）を読む。
    expect(Object.keys(fixtures).sort()).toEqual(['cases', 'protocol']);
    expect(fixtures.protocol).toBe(MANAGED_RUNTIME_PROVIDER_PROTOCOL);
    expect(
      new Set(fixtures.cases.map((entry) => Object.keys(entry).sort().join())),
    ).toEqual(new Set(['name,request,valid']));
  });

  // 【補足】サイズ上限（prepare は 1 MiB）が operation 部分だけでなく、エンベロープ全体の JSON バイト数に
  // 適用されることを境界値で検証する。ちょうど上限のものは受理、1 バイト超えたものは拒否。
  it('bounds the whole composed envelope, not only its operation', () => {
    const envelope = (content: string) => ({
      protocolVersion: 1,
      providerProtocol: MANAGED_RUNTIME_PROVIDER_PROTOCOL,
      session,
      operation: {
        kind: 'prepare',
        identity,
        toolName: 'write_file',
        input: { file_path: '/workspace/note.txt', content },
      },
    });
    const limit = managedRuntimeProviderLimit('prepare');
    const base = Buffer.byteLength(JSON.stringify(envelope('')), 'utf8');
    const exact = envelope('x'.repeat(limit - base));
    expect(parseManagedRuntimeProviderRequest(exact)).toEqual(exact);
    expect(() =>
      parseManagedRuntimeProviderRequest(
        envelope('x'.repeat(limit - base + 1)),
      ),
    ).toThrow('Managed Tool JSON exceeds size limit.');
  });

  it('admits the terminal turn kind so the Session-close drain can release it', () => {
    // The web terminal's derived Runtime Session carries turnKind 'terminal'
    // and holds no provider runtime. The Session-close drain still releases
    // it through this envelope; rejecting the turn kind here would fail the
    // release and wedge the Harness Session close permanently (D9-2).
    //
    // 日本語
    // Web ターミナルから派生した Runtime セッションは turnKind が 'terminal' で、プロバイダーのランタイムを
    // 持たない。それでもセッション終了時の後始末（drain）はこのエンベロープを通じて release する。
    // ここでこのターン種別を拒否すると release が失敗し、ハーネスセッションの終了が永久に詰まる（D9-2）。
    // 【補足】'bootstrap' / 'continuation' / 'terminal' の 3 種は受理、それ以外（'other'）は拒否されることを確認する。
    const envelope = (turnKind: string) => ({
      protocolVersion: 1,
      providerProtocol: MANAGED_RUNTIME_PROVIDER_PROTOCOL,
      session: { ...session, turnKind },
      operation: { kind: 'release' },
    });
    for (const turnKind of ['bootstrap', 'continuation', 'terminal']) {
      expect(parseManagedRuntimeProviderRequest(envelope(turnKind))).toEqual(
        envelope(turnKind),
      );
    }
    expect(() =>
      parseManagedRuntimeProviderRequest(envelope('other')),
    ).toThrow();
  });

  // 【補足】エンベロープのセッション ID は、ワーカー側でディレクトリ名などに使われ得るため、
  // パスとして安全な ASCII（英数字と . _ -、ただし '..' は不可、1〜512 文字）だけを許す。
  // 検証は 3 段構え: (1) 危険な ID（パス区切り、制御文字、双方向制御文字、ゼロ幅文字、全角スラッシュ、
  // 非 ASCII の文字・数字、孤立サロゲート、513 文字）がすべて同じメッセージで拒否される、
  // (2) 実運用で使われる不透明な ID は受理される、(3) ASCII 全 128 文字を総当たりし、許可リストとちょうど一致する。
  it('admits only path-safe ASCII envelope Session ids', () => {
    const request = (patch: Partial<ManagedRuntimeProviderSession>) => ({
      protocolVersion: 1,
      providerProtocol: MANAGED_RUNTIME_PROVIDER_PROTOCOL,
      session: { ...session, ...patch },
      operation: { kind: 'acquire' },
    });
    const refused = [
      '',
      '.',
      '..',
      'a..b',
      'a/b',
      'a\\b',
      'a b',
      'a:b',
      'a\u0000b',
      'a\u0001b',
      'a\u2028b',
      'a\u202eb',
      'a\u200bb',
      'a\uff0fb',
      // Letters and digits outside ASCII.
      // ASCII 以外の文字・数字（é、中、キリル文字の а、アラビア数字の ٣、全角の １、絵文字、孤立サロゲート）。
      'a\u00e9b',
      'a\u4e2db',
      'a\u0430b',
      'a\u0663b',
      'a\uff11b',
      'a\ud83d\ude00b',
      'a\ud800b',
      'x'.repeat(513),
    ].flatMap((id) =>
      (['harnessSessionId', 'runtimeSessionId'] as const).map((key) => {
        try {
          parseManagedRuntimeProviderRequest(request({ [key]: id }));
          return `${key} ${JSON.stringify(id)} was admitted`;
        } catch (error) {
          return (error as Error).message;
        }
      }),
    );
    expect(new Set(refused)).toEqual(
      new Set([
        "Managed Runtime provider Session identity must be 1-512 ASCII letters, digits, '.', '_' or '-', without '..'.",
      ]),
    );
    // Opaque ids stay admitted: the Broker's fault gates drive this route
    // with them, and every in-repo producer mints UUIDs or prefix_<hex>.
    // 不透明な（意味を持たない）ID は引き続き受理される。ブローカーの障害注入ゲート（fault gates）は
    // そうした ID でこのルートを叩くし、リポジトリ内の生成元はすべて UUID か prefix_<16進> を発行している。
    for (const id of [
      'harness-1',
      'runtime-session-1',
      'turn_0123456789abcdef',
      'a.b',
      'x'.repeat(512),
      session.runtimeSessionId,
    ])
      expect(
        parseManagedRuntimeProviderRequest(request({ runtimeSessionId: id }))
          .session.runtimeSessionId,
      ).toBe(id);
    // Every ASCII character, inside an id: exactly the allow-list admits.
    // ID の中に ASCII の全文字を 1 つずつ入れて試し、受理されるのがちょうど許可リストの文字だけであることを確認する。
    const allowed =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-';
    const admitted = [];
    for (let code = 0; code < 0x80; code++) {
      const character = String.fromCharCode(code);
      try {
        parseManagedRuntimeProviderRequest(
          request({ runtimeSessionId: `a${character}b` }),
        );
        admitted.push(character);
      } catch {
        // refused
        // 拒否された
      }
    }
    expect(admitted.join('')).toBe(
      [...allowed]
        .sort((left, right) => left.charCodeAt(0) - right.charCodeAt(0))
        .join(''),
    );
  });

  // 【補足】prepare 操作の任意項目 modification（ユーザーが確認画面で内容を編集した場合の差し替え情報）と
  // mediaContext（モデルが画像入力に対応しているか）を検証する。modification.source の sessionId が
  // 別セッション（harnessSessionId）を指していれば「Session identity conflicts」で拒否、
  // mediaContext の真偽値が文字列なら拒否されることを確認する。
  it('validates optional preparation values and their original Session', () => {
    const operation = {
      kind: 'prepare',
      identity,
      toolName: 'write_file',
      input: { content: 'next' },
      modification: { source: reference, newContent: 'next' },
      mediaContext: { inputModalities: { image: true } },
    };
    expect(parseManagedRuntimeProviderOperation(operation, session)).toEqual(
      operation,
    );
    expect(() =>
      parseManagedRuntimeProviderOperation(
        {
          ...operation,
          modification: {
            ...operation.modification,
            source: { ...reference, sessionId: session.harnessSessionId },
          },
        },
        session,
      ),
    ).toThrow('Session identity conflicts');
    expect(() =>
      parseManagedRuntimeProviderOperation(
        {
          ...operation,
          mediaContext: { inputModalities: { image: 'yes' } },
        },
        session,
      ),
    ).toThrow();
  });

  // 【補足】副作用を起こす前に拒否されるべき不正な操作の一覧。
  //   - confirm: 'restore_previous' は受け付けない結果、未知の phase、payload の不正な形
  //   - status: afterSequence が負数や小数
  //   - prepare: input が配列、または 1 MiB 上限を超える大きさ
  it.each([
    { kind: 'confirm', reference, outcome: 'restore_previous' },
    { kind: 'confirm', reference, outcome: 'proceed_once', phase: 'other' },
    {
      kind: 'confirm',
      reference,
      outcome: 'proceed_once',
      payload: { allow: true },
    },
    { kind: 'status', reference, afterSequence: -1 },
    { kind: 'status', reference, afterSequence: 1.5 },
    { kind: 'prepare', identity, toolName: 'read_file', input: [] },
    {
      kind: 'prepare',
      identity,
      toolName: 'read_file',
      input: { text: 'x'.repeat(1024 * 1024) },
    },
  ])('rejects malformed $kind before effects', (operation) => {
    expect(() =>
      parseManagedRuntimeProviderOperation(operation, session),
    ).toThrow();
  });

  // 【補足】パース結果が入力の深いコピー（structuredClone）であることを確認する。
  // 入力オブジェクトを後から書き換えても、検証済みの値（実行中のリクエスト）は変わらない。
  // Java で言えば防御的コピー（defensive copy）に相当する。
  it('copies admitted values so callers cannot change an in-flight request', () => {
    const input = { content: 'first' };
    const parsed = parseManagedRuntimeProviderOperation(
      {
        kind: 'prepare',
        identity,
        toolName: 'write_file',
        input,
      },
      session,
    );
    input.content = 'second';
    expect(parsed).toMatchObject({ input: { content: 'first' } });
  });

  // 【補足】manifest（利用可能ツール一覧）の結果は、tools の内容から計算したダイジェストと
  // capabilityDigest が一致しなければ拒否される（'digest changed'）。ツール一覧の改ざんや食い違いを検出するため。
  it('pins manifest contents to its capability digest', () => {
    const manifest = {
      tools: [],
      capabilityDigest: managedToolDigest([]),
      policyRevision: 'policy-1',
    };
    expect(
      parseManagedRuntimeProviderResult(
        { kind: 'manifest' },
        manifest,
        session,
      ),
    ).toEqual(manifest);
    expect(() =>
      parseManagedRuntimeProviderResult(
        { kind: 'manifest' },
        {
          ...manifest,
          capabilityDigest: 'a'.repeat(64),
        },
        session,
      ),
    ).toThrow('digest changed');
  });

  // 【補足】workspace-context（QWEN.md / AGENTS.md の取得）の結果検証。既知のファイル名のみ、
  // 定義順（QWEN.md → AGENTS.md）、重複なし、text は文字列、余計なキー（path）なし、
  // 文字数上限 MANAGED_WORKSPACE_CONTEXT_FILE_CHARS 以内であることを要求する。
  // 操作側も余計なキー（path）を持つと拒否される（任意パスの読み取りを防ぐ）。
  it('admits only the known context files, in order and within the cap', () => {
    const operation = { kind: 'workspace-context' } as const;
    const parse = (files: unknown) =>
      parseManagedRuntimeProviderResult(operation, { files }, session);
    const files = [
      { name: 'QWEN.md', text: 'rules' },
      { name: 'AGENTS.md', text: '' },
    ];
    expect(parse(files)).toEqual(files);
    expect(parse([])).toEqual([]);
    expect(
      parseManagedRuntimeProviderOperation(
        { kind: 'workspace-context' },
        session,
      ),
    ).toEqual(operation);
    for (const invalid of [
      [{ name: '../etc/passwd', text: 'x' }],
      [files[1], files[0]],
      [files[0], files[0]],
      [{ name: 'QWEN.md', text: 1 }],
      [{ name: 'QWEN.md', text: 'x', path: '/etc' }],
      [
        {
          name: 'QWEN.md',
          text: 'x'.repeat(MANAGED_WORKSPACE_CONTEXT_FILE_CHARS + 1),
        },
      ],
    ])
      expect(() => parse(invalid)).toThrow();
    expect(() =>
      parseManagedRuntimeProviderOperation(
        { kind: 'workspace-context', path: '/' },
        session,
      ),
    ).toThrow();
  });

  // 【補足】prepare の結果（準備済み呼び出し）は、元リクエストの sessionId / promptId / policyRevision と
  // 正規化済み引数（params）と一致しなければ拒否される。プロバイダーが別の呼び出しの結果を返す事故を防ぐ。
  it('pins prepared references and normalized arguments to the original request', () => {
    const operation: ManagedRuntimeProviderOperation = {
      kind: 'prepare',
      identity,
      toolName: 'read_file',
      input: { file_path: 'note.txt' },
    };
    const prepared = {
      ...reference,
      params: operation.input,
      description: 'Read file',
      locations: [],
      defaultPermission: 'allow',
      requiresUserInteraction: false,
      toolUseId: 'toolu_1',
    };
    expect(
      parseManagedRuntimeProviderResult(operation, prepared, session),
    ).toEqual(prepared);
    for (const changed of [
      { sessionId: session.harnessSessionId },
      { promptId: 'another-turn' },
      { policyRevision: 'another-policy' },
      { params: { file_path: 'another.txt' } },
    ])
      expect(() =>
        parseManagedRuntimeProviderResult(
          operation,
          { ...prepared, ...changed },
          session,
        ),
      ).toThrow();
  });

  // 【補足】history の所有者はハーネスセッションでなければならず、runtimeSessionId が所有者なら拒否
  // （'owner changed'）。また execute の結果として、このプロトコルの形式でない生の Tool v2 形式
  // （responseParts を持つ成功結果）を返した場合も拒否されることを確認する。
  it('rejects foreign history owners and raw Tool v2 success results', () => {
    expect(() =>
      parseManagedRuntimeProviderResult(
        { kind: 'history' },
        {
          ownerSessionId: session.runtimeSessionId,
          revision: 0,
          snapshots: [],
        },
        session,
      ),
    ).toThrow('owner changed');
    expect(() =>
      parseManagedRuntimeProviderResult(
        { kind: 'execute', reference },
        {
          executionStatus: 'success',
          responseParts: [],
        },
        session,
      ),
    ).toThrow();
  });

  // 【補足】結果の「型の厳密さ」を検証する。
  //   - begin-turn のような戻り値なし（void）の応答は null のみ受理（{} は拒否）
  //   - release も null 以外（false など）は拒否
  //   - status で呼び出しが見つからない場合は { state: 'unknown' } のみで、余計な result を付けると拒否
  it('distinguishes void acknowledgements, terminal proof and unknown lookup', () => {
    expect(
      parseManagedRuntimeProviderResult(
        { kind: 'begin-turn', identity },
        null,
        session,
      ),
    ).toBeNull();
    expect(() =>
      parseManagedRuntimeProviderResult(
        { kind: 'begin-turn', identity },
        {},
        session,
      ),
    ).toThrow();
    expect(() =>
      parseManagedRuntimeProviderResult({ kind: 'release' }, false, session),
    ).toThrow();
    expect(
      parseManagedRuntimeProviderResult(
        { kind: 'status', reference },
        { state: 'unknown' },
        session,
      ),
    ).toEqual({ state: 'unknown' });
    expect(() =>
      parseManagedRuntimeProviderResult(
        { kind: 'status', reference },
        {
          state: 'unknown',
          result: { executionStatus: 'not_started' },
        },
        session,
      ),
    ).toThrow();
  });

  // 【補足】status の結果で、シーケンス番号（lastSeq / firstAvailableSeq）が負数・小数なら拒否。
  // また state が 'executing'（実行中）なのに確定結果（result）を含む「早すぎる結果」も拒否する。
  it('rejects malformed status shapes and premature results', () => {
    const status: ManagedRuntimeProviderOperation = {
      kind: 'status',
      reference,
    };
    const base = {
      state: 'executing',
      cancelRequested: false,
      lastSeq: 1,
      firstAvailableSeq: 1,
      progressGap: false,
      progress: [],
    };
    expect(parseManagedRuntimeProviderResult(status, base, session)).toEqual(
      base,
    );
    for (const bad of [
      { ...base, lastSeq: -1 },
      { ...base, lastSeq: 1.5 },
      { ...base, firstAvailableSeq: -1 },
      { ...base, result: { executionStatus: 'success' } },
    ]) {
      expect(() =>
        parseManagedRuntimeProviderResult(status, bad, session),
      ).toThrow();
    }
  });

  // 【補足】共有フィクスチャに、confirm で受理されるすべての確認結果（ToolConfirmationOutcome の値から
  // RestorePrevious を除いたもの）の valid ケースが揃っていることを確認する。
  // core 側に新しい確認結果が追加されたとき、フィクスチャ（＝Java 側の検証）の更新漏れを検出する。
  it('pins every accepted confirm outcome in the shared corpus', () => {
    const pinned = new Set(
      fixtures.cases
        .filter(
          (entry) => entry.valid && entry.request.operation?.kind === 'confirm',
        )
        .map((entry) => entry.request.operation?.outcome),
    );
    expect(pinned).toEqual(
      new Set(
        Object.values(ToolConfirmationOutcome).filter(
          (outcome) => outcome !== ToolConfirmationOutcome.RestorePrevious,
        ),
      ),
    );
  });

  // 【補足】confirmation（確認画面に出す内容）の 4 種類（exec: コマンド実行、edit: ファイル編集、
  // mcp: MCP ツール、info: URL 取得など）それぞれについて、完全な値は受理され、
  // 必須フィールドが 1 つでも欠けるか型が違う（数値 7）と拒否されることを網羅的に確認する。
  it('requires the fields of each confirmation variant', () => {
    const confirmation = { kind: 'confirmation', reference } as const;
    const complete = [
      { type: 'exec', title: 'Run', command: 'rm -rf /w', rootCommand: 'rm' },
      {
        type: 'edit',
        title: 'Edit',
        fileName: 'a.txt',
        filePath: '/w/a.txt',
        fileDiff: '',
        originalContent: null,
        newContent: 'x',
        isModifying: false,
      },
      {
        type: 'mcp',
        title: 'MCP',
        serverName: 'server',
        toolName: 'tool',
        toolDisplayName: 'Tool',
      },
      { type: 'info', title: 'Info', prompt: 'Fetch it?', urls: ['https://x'] },
    ];
    for (const value of complete)
      expect(
        parseManagedRuntimeProviderResult(confirmation, value, session),
      ).toEqual(value);
    const required: Record<string, string[]> = {
      exec: ['title', 'command', 'rootCommand'],
      edit: [
        'title',
        'fileName',
        'filePath',
        'fileDiff',
        'originalContent',
        'newContent',
      ],
      mcp: ['title', 'serverName', 'toolName', 'toolDisplayName'],
      info: ['title', 'prompt'],
    };
    // Each required field, missing or of the wrong type, is refused.
    // 各必須フィールドについて、欠けている場合も型が違う場合も拒否される。
    // 【補足】flatMap で「フィールドを削除した版」と「数値 7 に差し替えた版」を全組み合わせ生成している。
    const incomplete = complete.flatMap((value) =>
      required[value.type].flatMap((field) => [
        Object.fromEntries(
          Object.entries(value).filter(([key]) => key !== field),
        ),
        { ...value, [field]: 7 },
      ]),
    );
    for (const value of incomplete)
      expect(() =>
        parseManagedRuntimeProviderResult(confirmation, value, session),
      ).toThrow();
  });

  // 【補足】ルート定義で宣言したレスポンス本文の上限（responseBodyLimitBytes）が、
  // 操作種別ごとの上限（managedRuntimeProviderLimit）の最大値と一致することを確認する。
  // 両者がずれると、HTTP 層で切られる／検証で通らない、といった不整合が起きる。
  it('ties the declared response bound to the enforced per-kind limits', () => {
    const kinds = [
      'acquire',
      'release',
      'manifest',
      'history',
      'begin-turn',
      'prepare',
      'confirmation',
      'confirm',
      'preflight',
      'bind-history',
      'checkpoint',
      'execute',
      'status',
      'cancel',
    ];
    expect(MANAGED_RUNTIME_PROVIDER_ROUTE.responseBodyLimitBytes).toBe(
      Math.max(...kinds.map(managedRuntimeProviderLimit)),
    );
  });

  // 【補足】fitManagedRuntimeProviderResult() のテスト群。この関数は execute / status / cancel の結果を
  // 引数の budget（バイト）に収まるまで「その場で（破壊的に）」縮める。収められないと HTTP の
  // サイズ制限で 400 になり、実行結果が UNKNOWN のまま取り残されるため、正当に大きな結果も観測可能にする目的がある。
  // 縮小の優先順位: 古い進捗の削除 → 切り詰めの届かない構造化表示/artifacts/フックの削除 →
  // テキストフィールドを共通レベルまで先頭末尾残しで切り詰め → 最後の手段で llmContent をスタブ化。
  // メディア（inlineData）を含む結果は、メディア自体を変えると別の受領物になるため変更せず、補助フィールドだけ縮める。
  describe('fitManagedRuntimeProviderResult', () => {
    const budget = 64 * 1024;
    const execute = { kind: 'execute', reference } as const;
    // 【補足】切り詰め時に本文の途中へ挿入される注記（省略文字数を含む）にマッチする正規表現。
    const NOTICE =
      /\n\[Managed Runtime provider omitted (\d+) characters here to fit the \d+-byte wire limit\.\]\n/;
    /** The characters a cut field kept, and the count its notice reports. （切り詰められたフィールドが残した文字（コードポイント単位の配列）と、注記が報告する省略文字数） */
    const cutOf = (text: string) => {
      const notice = text.match(NOTICE);
      expect(notice).not.toBeNull();
      return {
        kept: [...text.replace(notice![0], '')],
        omitted: Number(notice![1]),
      };
    };

    // 【補足】予算内の結果はそのまま（同一参照 toBe で）返り、execute/status/cancel 以外の操作
    // （ここでは prepare）の結果は予算を超えていても一切手を付けないことを確認する。
    it('leaves fitting results and non-observation kinds untouched', () => {
      const small = {
        executionStatus: 'success',
        result: { llmContent: 'ok' },
      };
      expect(fitManagedRuntimeProviderResult(execute, small, budget)).toBe(
        small,
      );
      const prepareResult = { description: 'x'.repeat(budget * 2) };
      expect(
        fitManagedRuntimeProviderResult(
          {
            kind: 'prepare',
            identity,
            toolName: 'read_file',
            input: {},
          },
          prepareResult,
          budget,
        ),
      ).toBe(prepareResult);
    });

    // 【補足】シェル結果の表示（shell_result）と llmContent が大きい場合、先頭と末尾を残して中央を注記に置き換え、
    // シェル表示には truncated=true が立つことを確認する。また 3 つのフィールド（llmContent / text / output）で
    // 切り詰めを分担し、最初のフィールドだけが空になるような偏りが無いこと（各 30% 超を保持）も検証する。
    it('cuts bulk result text head-and-tail with a notice and a truncated flag', () => {
      const display = {
        type: 'shell_result',
        version: 1,
        text: 't'.repeat(budget),
        output: 'x'.repeat(budget),
        directory: '/w',
        exitCode: 0,
        signal: null,
        pid: null,
        error: null,
        outcome: 'completed',
        notices: [],
        truncated: false,
        outputFiles: [],
      };
      const result = {
        executionStatus: 'success',
        result: { llmContent: 'l'.repeat(budget), returnDisplay: display },
      };
      const fitted = fitManagedRuntimeProviderResult(execute, result, budget);
      expect(fitted).toBe(result);
      expect(
        Buffer.byteLength(JSON.stringify(result), 'utf8'),
      ).toBeLessThanOrEqual(budget);
      expect(display.truncated).toBe(true);
      expect(display.output).toContain('Managed Runtime provider omitted');
      expect(display.output.startsWith('x')).toBe(true);
      expect(display.output.endsWith('x')).toBe(true);
      expect(result.result.llmContent).toContain(
        'Managed Runtime provider omitted',
      );
      // The three fields share the cut instead of the first being emptied.
      // 3 つのフィールドは、最初の 1 つが空にされるのではなく、切り詰めを分担する。
      for (const field of [
        result.result.llmContent,
        display.text,
        display.output,
      ])
        expect(field.length).toBeGreaterThan(budget * 0.3);
    });

    // 【補足】status の結果では、確定結果のテキストを切る前に古い進捗イベントから削除する。
    // 進捗は確定結果から再導出できるため。削除したことは progressGap=true と
    // firstAvailableSeq（残った最古の seq）でクライアントに伝わることを確認する。
    it('evicts oldest progress before cutting a settled result', () => {
      const status = {
        state: 'settled',
        cancelRequested: false,
        lastSeq: 6,
        firstAvailableSeq: 1,
        progressGap: false,
        // Distinct sizes, so the byte total cannot hide which end survived.
        // サイズを互いに違えておくことで、バイト合計からはどちらの端が残ったか分からない、という状況を避ける。
        progress: [1, 2, 3, 4, 5, 6].map((seq) => ({
          seq,
          output: 'p'.repeat(1024 + seq),
        })),
        result: {
          executionStatus: 'success',
          result: { llmContent: 'short' },
        },
      };
      const fitted = fitManagedRuntimeProviderResult(
        { kind: 'status', reference },
        status,
        2048,
      );
      expect(fitted).toBe(status);
      expect(
        Buffer.byteLength(JSON.stringify(status), 'utf8'),
      ).toBeLessThanOrEqual(2048);
      expect(status.progressGap).toBe(true);
      expect(status.progress.map((event) => event.seq)).toEqual([6]);
      expect(status.firstAvailableSeq).toBe(6);
      expect(status.progress[0].seq).toBe(status.firstAvailableSeq);
      expect(status.result.result.llmContent).toBe('short');
    });

    // 【補足】切り詰めは「文字数」ではなく「JSON エンコード後のバイト数」で行い、かつコードポイント
    // （サロゲートペア含む）を途中で分割しないことを、UTF-8 で 2/3/4 バイトの文字、孤立サロゲート（\uXXXX で 6 バイト）、
    // 制御文字（\u0001 で 6 バイト）、短縮エスケープ（\n, \", \\ で 2 バイト）で確認する。
    // 予算の 99% 超を使い切る（無駄に削りすぎない）ことと、残った文字数 + 省略数 = 元の文字数も検証する。
    it.each([
      ['three-byte text', '中', 444_444],
      ['two-byte text', 'é', 600_000],
      ['surrogate pairs', '\u{1F600}', 300_000],
      ['unpaired surrogates', '\uD800', 200_000],
      ['JSON-escaped controls', '\u0001', 200_000],
      ['short-escaped newlines', '\n', 600_000],
      ['escaped quotes', '"', 600_000],
      ['escaped backslashes', '\\', 600_000],
    ])(
      'cuts %s by its encoded bytes without splitting a code point',
      (_label, unit, count) => {
        const limit = 1024 * 1024;
        const result = {
          executionStatus: 'success',
          result: { llmContent: unit.repeat(count) },
        };
        fitManagedRuntimeProviderResult(execute, result, limit);
        const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
        expect(bytes).toBeLessThanOrEqual(limit);
        expect(bytes).toBeGreaterThan(limit * 0.99);
        // Spreading yields whole code points: a split pair would leave a
        // half that differs from the unit.
        // スプレッド構文 [...text] はコードポイント単位に分解する。サロゲートペアが分割されていれば、
        // 元の文字（unit）と異なる片割れが残るので検出できる。
        const { kept, omitted } = cutOf(result.result.llmContent);
        expect(kept.every((character) => character === unit)).toBe(true);
        expect(kept.length + omitted).toBe(count);
      },
    );

    // 【補足】複数フィールドを切るとき、全フィールドに共通の「レベル」（残すバイト数）を 1 つ決め、
    // それより大きいフィールドだけを切る。レベル以下の短いフィールド（error.message）はそのまま残る。
    // 各フィールドの注記の省略数が正確であること（残り + 省略 = 5000）も確認する。
    it('shares one level between fields and counts each cut exactly', () => {
      const result = {
        executionStatus: 'success',
        result: {
          llmContent: 'a'.repeat(5000),
          returnDisplay: 'c'.repeat(5000),
        },
        error: { message: 'e'.repeat(80) },
      };
      fitManagedRuntimeProviderResult(execute, result, 400);
      const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
      expect(bytes).toBeLessThanOrEqual(400);
      expect(bytes).toBeGreaterThan(396);
      // Below the common level, the message is left whole.
      // 共通レベルより短いので、メッセージは丸ごと残る。
      expect(result.error.message).toBe('e'.repeat(80));
      for (const [field, letter] of [
        [result.result.llmContent, 'a'],
        [result.result.returnDisplay, 'c'],
      ] as const) {
        const { kept, omitted } = cutOf(field);
        expect(kept.length).toBeGreaterThan(0);
        expect(kept.every((character) => character === letter)).toBe(true);
        expect(kept.length + omitted).toBe(5000);
      }
    });

    // 【補足】注記より短いフィールドを「切る」と注記の分だけかえって大きくなるので切らない。
    // その結果予算に収まらない場合は、最終手段として llmContent がスタブ（定型文）に置き換わることを確認する。
    it('never grows a field too short to hold its notice', () => {
      const result = {
        executionStatus: 'success',
        result: { llmContent: 'a'.repeat(5000) },
        error: { message: 'e'.repeat(80) },
      };
      // The level falls below the message's notice: cutting it would add
      // bytes, so it stays, and the result is stubbed instead.
      // レベルがメッセージの注記サイズより下がる。切るとかえってバイト数が増えるので、メッセージはそのまま残し、
      // 代わりに結果（llmContent）がスタブ化される。
      fitManagedRuntimeProviderResult(execute, result, 200);
      expect(result.error.message).toBe('e'.repeat(80));
      expect(result.result.llmContent).not.toContain('aaa');
    });

    // 【補足】大きい llmContent（60,000 文字）だけが切られ、共通レベル以下の returnDisplay（10,000 文字）は
    // 無傷で残ることを確認する。予算の 99% 超を使い切ることも検証する。
    it('leaves a field below the common level whole', () => {
      const limit = 48 * 1024;
      const result = {
        executionStatus: 'success',
        result: {
          llmContent: 'a'.repeat(60_000),
          returnDisplay: 'c'.repeat(10_000),
        },
      };
      fitManagedRuntimeProviderResult(execute, result, limit);
      const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
      expect(bytes).toBeLessThanOrEqual(limit);
      expect(bytes).toBeGreaterThan(limit * 0.99);
      expect(result.result.returnDisplay).toBe('c'.repeat(10_000));
      const { kept, omitted } = cutOf(result.result.llmContent);
      expect(kept.length + omitted).toBe(60_000);
    });

    it.each([
      ['far larger than the budget', () => 1024 * 1024],
      // Fits alone, but not beside the notice a cut would leave.
      // フック単体なら収まるが、切り詰めで残る注記と並べると収まらない大きさ。
      [
        'too large to sit beside a notice',
        (skeleton: number) => 1024 * 1024 - skeleton - 50,
      ],
    ])('drops hooks first when they are %s', (_label, hookSize) => {
      // 【補足】フック結果（postHook）は切り詰めの対象外なので、テキストを全部切っても収まらない場合は
      // テキストを切る前に postHook を丸ごと削除し、モデル向けの llmContent を無傷で残すことを確認する。
      // skeleton は中身を空にした結果の JSON バイト数（固定部分の大きさ）。
      const limit = 1024 * 1024;
      const skeleton = Buffer.byteLength(
        JSON.stringify({
          executionStatus: 'success',
          result: { llmContent: '' },
          postHook: { note: '' },
        }),
        'utf8',
      );
      const result = {
        executionStatus: 'success',
        result: { llmContent: 'l'.repeat(1000) },
        postHook: { note: 'h'.repeat(hookSize(skeleton)) },
      };
      fitManagedRuntimeProviderResult(execute, result, limit);
      expect(
        Buffer.byteLength(JSON.stringify(result), 'utf8'),
      ).toBeLessThanOrEqual(limit);
      expect(result).not.toHaveProperty('postHook');
      expect(result.result.llmContent).toBe('l'.repeat(1000));
    });

    // 【補足】共通レベルを計算するとき、各フィールドに入る注記のバイト数も正確に数えることを、
    // 1 バイト単位でぎりぎりの境界条件で確認する。注記を無視した計算だとフックが収まらないと誤判定して
    // 削除されてしまうが、正しく数えればフックは残る。
    it('counts each notice when sharing the cut, so hooks stay whenever they fit', () => {
      const limit = 1024 * 1024;
      const noticeBytes = (count: number) =>
        Buffer.byteLength(
          JSON.stringify(
            `\n[Managed Runtime provider omitted ${count} characters here to fit the ${limit}-byte wire limit.]\n`,
          ),
          'utf8',
        ) - 2;
      const skeleton = Buffer.byteLength(
        JSON.stringify({
          executionStatus: 'success',
          result: { llmContent: '', returnDisplay: '' },
          postHook: { note: '' },
        }),
        'utf8',
      );
      // The long field's notice is larger than the short field's; the hook
      // leaves room for exactly that notice and 96 bytes of the short field,
      // one byte less than a level that ignored the notices would give it.
      // 長いフィールドの注記は短いフィールドの注記より大きい。フックは、ちょうどその注記と短いフィールドの
      // 96 バイト分の余地だけを残す大きさにしてある。これは注記を無視したレベル計算が与える量より 1 バイト少ない。
      const hook = limit - skeleton - noticeBytes(1_000_000) - 96;
      const result = {
        executionStatus: 'success',
        result: {
          llmContent: 'a'.repeat(1_000_000),
          returnDisplay: 'c'.repeat(500),
        },
        postHook: { note: 'h'.repeat(hook) },
      };
      fitManagedRuntimeProviderResult(execute, result, limit);
      expect(
        Buffer.byteLength(JSON.stringify(result), 'utf8'),
      ).toBeLessThanOrEqual(limit);
      expect(result.postHook.note).toHaveLength(hook);
      expect(cutOf(result.result.llmContent)).toEqual({
        kept: [],
        omitted: 1_000_000,
      });
      const display = cutOf(result.result.returnDisplay);
      expect(display.kept.length + display.omitted).toBe(500);
    });

    // 【補足】切り詰めの届かない構造化表示（編集ツールのファイル差分 returnDisplay オブジェクト）が溢れる場合、
    // モデル向けの llmContent を切ったりフックを消したりする前に、表示を文字列のスタブに置き換えることを確認する。
    // 表示はクライアント画面用でしかなく、モデルの文脈を優先するため。
    it('stubs a display the cut cannot reach before cutting the model content or dropping hooks', () => {
      const limit = 1024 * 1024;
      // An edit's answer is longer than any notice; its file diff is the
      // part that overflows.
      // 編集ツールの回答は注記より長い。溢れるのはファイル差分の部分である。
      const llmContent = `The file /w/a.json has been updated.\n${'y'.repeat(2000)}`;
      const result = {
        executionStatus: 'success',
        result: {
          llmContent,
          returnDisplay: {
            fileDiff: 'x'.repeat(limit),
            fileName: 'a.json',
            originalContent: 'o'.repeat(1000),
            newContent: 'n'.repeat(1000),
          },
        },
        postHook: { note: 'kept' },
      };
      fitManagedRuntimeProviderResult(execute, result, limit);
      expect(
        Buffer.byteLength(JSON.stringify(result), 'utf8'),
      ).toBeLessThanOrEqual(limit);
      expect(result.result.llmContent).toBe(llmContent);
      expect(result.postHook).toEqual({ note: 'kept' });
      expect(typeof result.result.returnDisplay).toBe('string');
    });

    // 【補足】同様に、切り詰めの届かない artifacts（成果物の一覧）が溢れる場合は、llmContent やフックより先に
    // artifacts を削除することを確認する。
    it('drops artifacts the cut cannot reach before cutting the model content or dropping hooks', () => {
      const limit = 1024 * 1024;
      const result = {
        executionStatus: 'success',
        result: {
          llmContent: 'l'.repeat(1000),
          artifacts: [{ title: 'report', description: 'd'.repeat(limit) }],
        },
        postHook: { note: 'kept' },
      };
      fitManagedRuntimeProviderResult(execute, result, limit);
      expect(
        Buffer.byteLength(JSON.stringify(result), 'utf8'),
      ).toBeLessThanOrEqual(limit);
      expect(result.result).not.toHaveProperty('artifacts');
      expect(result.result.llmContent).toBe('l'.repeat(1000));
      expect(result.postHook).toEqual({ note: 'kept' });
    });

    // 【補足】逆に、テキストを切れば収まる場合は小さな artifacts を削除せず残すことを確認する（削りすぎない）。
    it('keeps artifacts that fit beside the cut text', () => {
      const limit = 1024 * 1024;
      const artifacts = [{ title: 'report', description: 'small' }];
      const result = {
        executionStatus: 'success',
        result: { llmContent: 'l'.repeat(2 * limit), artifacts },
      };
      fitManagedRuntimeProviderResult(execute, result, limit);
      expect(
        Buffer.byteLength(JSON.stringify(result), 'utf8'),
      ).toBeLessThanOrEqual(limit);
      expect(result.result.artifacts).toEqual(artifacts);
      expect(result.result.llmContent.length).toBeLessThan(limit);
    });

    // 【補足】シェル表示をスタブ化すると、その中の text/output は切り詰め対象から外れる。
    // スタブ化の後にスロット（切り詰め対象フィールド）を測り直し、残った llmContent だけで
    // 予算をほぼ使い切るように再計算されることを確認する。
    it('re-measures the text after stubbing a display that alone overflows', () => {
      // A shell display's uncut part is bounded (8 KiB of directory and file
      // names), so only a small budget lets it overflow on its own.
      // シェル表示のうち切り詰められない部分（ディレクトリ名・ファイル名）は 8 KiB までに制限されているので、
      // それ単独で溢れさせるには小さい予算にするしかない。
      const limit = 6000;
      const result = {
        executionStatus: 'success',
        result: {
          llmContent: 'l'.repeat(20_000),
          returnDisplay: {
            type: 'shell_result',
            version: 1,
            text: 't'.repeat(20_000),
            output: 'o'.repeat(20_000),
            directory: 'd'.repeat(8000),
            exitCode: 0,
            signal: null,
            pid: null,
            error: null,
            outcome: 'completed',
            notices: [],
            truncated: false,
            outputFiles: [],
          } as unknown,
        },
      };
      fitManagedRuntimeProviderResult(execute, result, limit);
      const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
      expect(bytes).toBeLessThanOrEqual(limit);
      expect(bytes).toBeGreaterThan(limit * 0.99);
      expect(typeof result.result.returnDisplay).toBe('string');
      const { kept, omitted } = cutOf(result.result.llmContent);
      expect(kept.length + omitted).toBe(20_000);
    });

    // 【補足】許可サイズを超えるインラインメディア（画像）は縮めずにエラー（'media result exceeds its admitted
    // budget'）にし、しかも結果オブジェクトを一切変更しない（ハッシュが一致する）ことを確認する。
    // ランタイムが保持している結果（受領物）と食い違わないようにするため。
    it('refuses unadmitted media without replacing its retained outcome', () => {
      const limit = 1024 * 1024;
      const result = {
        executionStatus: 'success',
        result: {
          llmContent: [
            { inlineData: { mimeType: 'image/png', data: 'A'.repeat(limit) } },
            { text: 'caption' },
          ] as unknown,
        },
      };
      const original = structuredClone(result);
      expect(() =>
        fitManagedRuntimeProviderResult(execute, result, limit),
      ).toThrow('media result exceeds its admitted budget');
      expect(resultDigest(result)).toBe(resultDigest(original));
    });

    // 【補足】許可上限ちょうどの最大メディア結果（画像 768 KiB + 説明文で計 896 KiB）を、
    // 512 文字の最大セッション ID を含むエンベロープ全体で 1 MiB に収める極限ケース。
    // execute / status / cancel のいずれでも、ツール結果は 1 バイトも変えず（ハッシュ一致）、
    // 代わりに postHook と進捗（status/cancel の場合）を削除して収め、縮小後の値がパース検証も通ることを確認する。
    it.each(['execute', 'status', 'cancel'] as const)(
      'preserves the entire maximum media result through %s fitting',
      (kind) => {
        const caption = { text: 'caption "中"\n' };
        const toolResult = {
          llmContent: [
            {
              inlineData: {
                mimeType: 'image/png',
                data: 'A'.repeat(MAX_PROVIDER_INLINE_MEDIA_BASE64_BYTES),
              },
            },
            caption,
          ],
          returnDisplay: 'original display',
        };
        caption.text += 'x'.repeat(
          MAX_PROVIDER_MEDIA_RESULT_BYTES -
            Buffer.byteLength(JSON.stringify(toolResult)),
        );
        const original = structuredClone(toolResult);
        const terminal = {
          executionStatus: 'success',
          result: toolResult,
          postHook: { note: 'h'.repeat(140 * 1024) },
        };
        const value =
          kind === 'execute'
            ? terminal
            : {
                state: 'settled',
                cancelRequested: false,
                lastSeq: Number.MAX_SAFE_INTEGER - 1,
                firstAvailableSeq: Number.MAX_SAFE_INTEGER - 1,
                progressGap: false,
                progress: [
                  {
                    seq: Number.MAX_SAFE_INTEGER - 1,
                    output: 'p'.repeat(300 * 1024),
                  },
                ],
                result: terminal,
              };
        const maximumSession = {
          ...session,
          harnessSessionId: 's'.repeat(512),
        };
        const envelope = (result: unknown) => ({
          protocolVersion: 1,
          providerProtocol: MANAGED_RUNTIME_PROVIDER_PROTOCOL,
          session: maximumSession,
          result,
        });
        const limit =
          1024 * 1024 - Buffer.byteLength(JSON.stringify(envelope(0))) + 1;
        fitManagedRuntimeProviderResult(
          kind === 'execute' ? execute : { kind, reference },
          value,
          limit,
        );
        expect(resultDigest(terminal.result)).toBe(resultDigest(original));
        expect(() =>
          parseManagedRuntimeProviderResult(
            kind === 'execute' ? execute : { kind, reference },
            value,
            maximumSession,
          ),
        ).not.toThrow();
        expect(terminal).not.toHaveProperty('postHook');
        expect(
          Buffer.byteLength(JSON.stringify(envelope(value))),
        ).toBeLessThanOrEqual(1024 * 1024);
        if ('progress' in value) {
          expect(value.progressGap).toBe(true);
          expect(value.progress).toEqual([]);
        }
      },
    );

    // 【補足】サイズに収まっていても、不正なインラインメディア（許可されない MIME タイプ、末尾ビットが不正な base64、
    // base64 でない文字列）は 'invalid inline media' で拒否され、結果は変更されないことを確認する。
    it.each([
      { mimeType: 'text/html', data: 'AA==' },
      { mimeType: 'image/png', data: 'AR==' },
      { mimeType: 'application/pdf', data: 'not-base64' },
    ])(
      'rejects invalid inline media even when its envelope fits',
      (inlineData) => {
        const result = {
          executionStatus: 'success',
          result: { llmContent: { inlineData }, returnDisplay: 'image' },
        };
        const original = structuredClone(result);
        expect(() =>
          fitManagedRuntimeProviderResult(execute, result, 1024 * 1024),
        ).toThrow('invalid inline media');
        expect(result).toEqual(original);
      },
    );

    // 【補足】テキスト切り詰めの対象外となる非メディアのパート（functionResponse）が巨大な場合、
    // 最終手段として llmContent 全体がスタブ文言に置き換えられることを確認する。
    it('stubs non-media content that the text cut cannot reach', () => {
      const limit = 1024 * 1024;
      const result = {
        executionStatus: 'success',
        result: {
          llmContent: [
            { functionResponse: { response: { text: 'x'.repeat(limit) } } },
          ],
        },
      };
      fitManagedRuntimeProviderResult(execute, result, limit);
      expect(result.result.llmContent).toBe(
        '[Managed Runtime provider omitted this tool result to fit the wire limit.]',
      );
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
        limit,
      );
    });

    // 【補足】画像自体は小さくても、メディアを含む結果全体の JSON が MAX_PROVIDER_MEDIA_RESULT_BYTES を
    // 超えていれば（説明文が大きすぎるなど）拒否されることを確認する。
    it('refuses a media-bearing result above its complete JSON budget', () => {
      const result = {
        executionStatus: 'success',
        result: {
          llmContent: [
            { inlineData: { mimeType: 'image/png', data: 'AA==' } },
            { text: 'x'.repeat(MAX_PROVIDER_MEDIA_RESULT_BYTES) },
          ],
        },
      };
      expect(() =>
        fitManagedRuntimeProviderResult(execute, result, 1024 * 1024),
      ).toThrow('media result exceeds its admitted budget');
    });

    // 【補足】メディア結果を収める際、postHook は必須項目（shouldStop / stopReason / hookError）だけに絞られ、
    // 大きな additionalContext は捨てられる。停止理由（stopReason）は収まる限りそのまま残ることを、
    // 短い（28 文字）・長め（5000 文字）の両方で確認する。メディア本体は不変（ハッシュ一致）。
    it.each([28, 5000])(
      'preserves a %i-character Hook stop reason when fitting media',
      (length) => {
        const stopReason = 'x'.repeat(length);
        const hookError = 'Hook failed.';
        const result = {
          executionStatus: 'success',
          result: {
            llmContent: {
              inlineData: {
                mimeType: 'image/png',
                data: 'A'.repeat(MAX_PROVIDER_INLINE_MEDIA_BASE64_BYTES),
              },
            },
          },
          postHook: {
            shouldStop: true,
            stopReason,
            hookError,
            additionalContext: 'c'.repeat(512 * 1024),
          },
        };
        const original = resultDigest(result.result);
        fitManagedRuntimeProviderResult(execute, result, 1024 * 1024);
        expect(result.postHook).toEqual({
          shouldStop: true,
          stopReason,
          hookError,
        });
        expect(resultDigest(result.result)).toBe(original);
      },
    );

    // 【補足】stopReason / hookError のうち巨大な方（1 MiB）だけが「omitted to fit」の定型文に置き換わり、
    // もう一方と shouldStop はそのまま残ることを確認する（大きい順に 1 つずつ置換する実装の検証）。
    it.each(['stopReason', 'hookError'])(
      'trims only the oversized Hook %s diagnostic',
      (field) => {
        const result = {
          executionStatus: 'success',
          result: {
            llmContent: {
              inlineData: {
                mimeType: 'image/png',
                data: 'A'.repeat(MAX_PROVIDER_INLINE_MEDIA_BASE64_BYTES),
              },
            },
          },
          postHook: {
            shouldStop: true,
            stopReason: 'Stop requested.',
            hookError: 'Hook failed.',
            [field]: 'x'.repeat(1024 * 1024),
          },
        };
        const original = resultDigest(result.result);
        fitManagedRuntimeProviderResult(execute, result, 1024 * 1024);
        expect(result.postHook.shouldStop).toBe(true);
        expect(result.postHook[field as 'stopReason' | 'hookError']).toContain(
          'omitted to fit',
        );
        expect(
          result.postHook[field === 'stopReason' ? 'hookError' : 'stopReason'],
        ).toBe(field === 'stopReason' ? 'Hook failed.' : 'Stop requested.');
        expect(resultDigest(result.result)).toBe(original);
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
          1024 * 1024,
        );
      },
    );

    // 【補足】予算（16 バイト）がどうやっても足りない場合はエラー（'media observation exceeds its wire budget'）。
    // その過程で補助フィールド（postHook / failureHook）は削除されるが、メディアを含むツール結果は元のまま残る。
    it('keeps original media when an impossible observation budget is refused', () => {
      const result = {
        executionStatus: 'success',
        result: {
          llmContent: { inlineData: { mimeType: 'image/png', data: 'AA==' } },
          returnDisplay: 'original display',
        },
        postHook: { note: 'auxiliary' },
        failureHook: { note: 'auxiliary' },
      };
      const original = structuredClone(result);
      expect(() =>
        fitManagedRuntimeProviderResult(execute, result, 16),
      ).toThrow('media observation exceeds its wire budget');
      expect(resultDigest(result.result)).toBe(resultDigest(original.result));
      expect(result).not.toHaveProperty('postHook');
      expect(result).not.toHaveProperty('failureHook');
    });

    // 【補足】テキストを切れば収まる場合、フック結果（postHook）は削除せず残すことを確認する（削りすぎない）。
    it('keeps hooks when cutting the text makes room', () => {
      const limit = 1024 * 1024;
      const postHook = { note: 'h'.repeat(1000) };
      const result = {
        executionStatus: 'success',
        result: { llmContent: 'l'.repeat(2 * limit) },
        postHook,
      };
      fitManagedRuntimeProviderResult(execute, result, limit);
      expect(
        Buffer.byteLength(JSON.stringify(result), 'utf8'),
      ).toBeLessThanOrEqual(limit);
      expect(result.postHook).toEqual({ note: 'h'.repeat(1000) });
      expect(result.result.llmContent).toContain(
        'Managed Runtime provider omitted',
      );
    });

    // 【補足】進捗・テキスト・構造化表示・フックがすべて巨大でも、最終的に予算内に収まり、
    // 「settled（確定）」「success」という終端状態だけは必ず伝わることを確認する。
    // 進捗が空になった場合 firstAvailableSeq は lastSeq + 1（＝取得できる進捗が無い）になる。
    it('keeps the terminal observation representable when everything is oversized', () => {
      const status = {
        state: 'settled',
        cancelRequested: false,
        lastSeq: 1,
        firstAvailableSeq: 1,
        progressGap: false,
        progress: [{ seq: 1, output: 'p'.repeat(budget) }],
        result: {
          executionStatus: 'success',
          result: {
            llmContent: 'l'.repeat(budget),
            returnDisplay: { custom: 'd'.repeat(budget) },
          },
          postHook: { note: 'h'.repeat(budget) },
        },
      };
      fitManagedRuntimeProviderResult(
        { kind: 'status', reference },
        status,
        budget,
      );
      expect(
        Buffer.byteLength(JSON.stringify(status), 'utf8'),
      ).toBeLessThanOrEqual(budget);
      expect(status.state).toBe('settled');
      expect(status.result.executionStatus).toBe('success');
      expect(status.progress).toEqual([]);
      expect(status.firstAvailableSeq).toBe(status.lastSeq + 1);
    });
  });
});

// 【補足】ホスト型ファイル履歴（raw-file-history 操作）の検証。bind の state の所有者はハーネスセッションで
// なければならない、prepare の promptId は空不可、paths は作業ディレクトリ相対で '../' や絶対パスは不可、
// 未知のキーを持つ操作は拒否、snapshot 結果の files の値に null は不可、をまとめて確認する。
// パストラバーサル（ディレクトリ外への書き込み・復元）を防ぐ意味がある。
it('validates raw file history ownership, paths and the closed operation shape', () => {
  const state = {
    ownerSessionId: session.harnessSessionId,
    snapshots: [],
    files: {},
  };
  expect(
    parseManagedRuntimeProviderOperation(
      { kind: 'raw-file-history', action: 'bind', state },
      session,
    ),
  ).toMatchObject({ state });
  const prepare = {
    kind: 'raw-file-history',
    action: 'prepare',
    promptId: 'original-prompt',
    paths: ['a'],
  };
  expect(parseManagedRuntimeProviderOperation(prepare, session)).toEqual(
    prepare,
  );
  for (const operation of [
    {
      kind: 'raw-file-history',
      action: 'bind',
      state: { ...state, ownerSessionId: session.runtimeSessionId },
    },
    {
      kind: 'raw-file-history',
      action: 'prepare',
      promptId: '',
      paths: ['a'],
    },
    {
      kind: 'raw-file-history',
      action: 'prepare',
      promptId: session.runtimeSessionId,
      paths: ['../a'],
    },
    {
      kind: 'raw-file-history',
      action: 'prepare',
      promptId: session.runtimeSessionId,
      paths: ['/a'],
    },
    { kind: 'raw-file-history', action: 'snapshot', unknown: true },
  ])
    expect(() =>
      parseManagedRuntimeProviderOperation(operation, session),
    ).toThrow();
  expect(() =>
    parseManagedRuntimeProviderResult(
      { kind: 'raw-file-history', action: 'snapshot' },
      { ...state, files: { a: null } },
      session,
    ),
  ).toThrow();
});

// 【補足】rewind（ファイルを過去のスナップショットへ巻き戻す）結果の検証。保存される受領物（receipt）として
// 矛盾のある結果を拒否する: filesChanged の重複、状態に存在しないファイル、プロトタイプ由来の名前（'constructor'）、
// conflict=true なのに変更ファイルがある、スナップショットの promptId が要求と違う、など。
// '__proto__' というファイル名は正当なキーとして扱えること（Object.fromEntries で作っているのはそのため）、
// './a.txt' のような正規化されていないパスや null は 'Invalid Hosted file history path.' になることも確認する。
it('refuses rewind outcomes that cannot form a valid stored receipt', () => {
  const promptId = session.runtimeSessionId;
  const backup = {
    backupFileName: null,
    version: 1,
    backupTime: '2026-10-01T00:00:00.000Z',
  };
  const state = {
    ownerSessionId: session.harnessSessionId,
    snapshots: [
      {
        promptId,
        timestamp: backup.backupTime,
        trackedFileBackups: Object.fromEntries([
          ['a.txt', backup],
          ['__proto__', backup],
        ]),
      },
    ],
    files: Object.fromEntries([
      ['a.txt', null],
      ['__proto__', null],
    ]),
  };
  const operation = {
    kind: 'raw-file-history',
    action: 'rewind',
    promptId,
  } as const;
  const outcome = {
    state,
    filesChanged: ['a.txt', '__proto__'],
    filesFailed: [],
    conflict: false,
  };
  for (const valid of [
    outcome,
    { ...outcome, filesChanged: [], conflict: true },
  ])
    expect(
      parseManagedRuntimeProviderResult(operation, valid, session),
    ).toEqual(valid);
  for (const invalid of [
    { ...outcome, filesChanged: ['a.txt', 'a.txt'] },
    { ...outcome, filesChanged: ['missing.txt'] },
    { ...outcome, filesChanged: ['constructor'] },
    { ...outcome, conflict: true },
    {
      ...outcome,
      state: {
        ...state,
        snapshots: [
          { ...state.snapshots[0], promptId: session.harnessSessionId },
        ],
      },
    },
  ])
    expect(() =>
      parseManagedRuntimeProviderResult(operation, invalid, session),
    ).toThrow(ManagedRuntimeProviderProtocolError);
  for (const filesChanged of [['./a.txt'], [null]])
    expect(() =>
      parseManagedRuntimeProviderResult(
        operation,
        { ...outcome, filesChanged },
        session,
      ),
    ).toThrow('Invalid Hosted file history path.');
});
