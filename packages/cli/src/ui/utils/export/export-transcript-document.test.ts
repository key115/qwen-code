// 【補足】このファイルの役割: export-transcript-document.ts の単体テスト。HTML エクスポート
// （/export html、formatters/html.ts）に埋め込む「トランスクリプト文書」（V1/V2 スキーマの JSON）の
// 生成関数 createExportTranscriptDocumentV1/V2 と、検証関数 assertExportTranscriptDocumentV1/V2 を検証する。
// エクスポートした HTML は第三者に共有されうるため、テストの大半は「漏らしてはいけない情報が漏れないこと」の確認:
// 1. 許可リスト（allowlist）方式の投影: 内部レコード・生の ID・ツール引数の秘密値を出さない
// 2. ホームディレクトリパス（/Users/alice, C:\Users\bob, /home/... とその URL エンコード版）を
//    `[home]` に伏字化する。デコードしきれない多重エンコードは安全側に倒して丸ごと省略する
// 3. URL の認証情報・クエリ・javascript: リンク・外部画像（トラッキング）を除去する
// 4. サイズ・件数・複雑度の予算（EXPORT_TRANSCRIPT_LIMITS_V1）超過時は例外で止めずに縮退し、
//    metadata.complete=false / truncated=true と diagnostics（診断情報）に記録する
// 5. assert 系の検証関数が、JSON Schema では表せない意味的な違反（ホームパス・危険 URL 等）も拒否する
// モックは使わず、record() ヘルパーで生の ChatRecord 相当のオブジェクトを組み立てて渡す。
import { describe, expect, it } from 'vitest';
import {
  EXPORT_TRANSCRIPT_LIMITS_V1,
  assertExportTranscriptDocumentV1,
  assertExportTranscriptDocumentV2,
  classifyPermissionResolutionForExport,
  createExportTranscriptDocumentV1,
  createExportTranscriptDocumentV2,
} from './export-transcript-document.js';
import { escapeJsonForHtmlScriptData } from './html-script-data.js';
import { expectWithinLatencyBudget } from '../../../test-utils/latency-budget.js';

// 【補足】CANARY（炭鉱のカナリア）は「出力に含まれてはいけない秘密」の目印文字列。テストでは
// これを内部フィールドやツール引数に仕込み、JSON.stringify(document) に含まれないことで漏洩の無さを確認する。
// EXPORT_OPTIONS は生成関数に渡すレンダラーバージョンとエクスポート時刻の共通値（as const で値を固定）。
const CANARY = 'CHAT_TRANSCRIPT_TEST_SECRET_DO_NOT_EXPORT';
const EXPORT_OPTIONS = {
  rendererVersion: '0.21.11-test.1',
  exportedAt: '2026-08-16T01:00:00.000Z',
} as const;

// 【補足】生のチャット記録（ChatRecord 相当）を作るヘルパー。既定はテキストが uuid と同じ user メッセージで、
// overrides で type / subtype / message / toolCallResult などを上書きする。
// parentUuid で記録同士を親子の鎖（会話の木構造）につなぐ。鎖が途切れると「履歴欠落」扱いになる。
// sessionId 'raw-session-id' や cwd の '/Users/tester' は、出力に漏れてはいけない値の例でもある。
function record(
  uuid: string,
  parentUuid: string | null,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    uuid,
    parentUuid,
    sessionId: 'raw-session-id',
    timestamp: '2026-08-16T00:00:00.000Z',
    cwd: '/Users/tester/project',
    version: 'test',
    type: 'user',
    message: { role: 'user', parts: [{ text: uuid }] },
    ...overrides,
  };
}

// 【補足】collect.ts の collectSessionData() が返すメタデータを模した共通入力。sessionId や uniqueFiles に
// CANARY やホームパスを含めており、これらが文書のメタデータに転記されないことも各テストで間接的に確認される。
const sessionData = {
  startTime: '2026-08-16T00:00:00.000Z',
  metadata: {
    sessionId: `session-${CANARY}`,
    startTime: '2026-08-16T00:00:00.000Z',
    exportTime: '2026-08-16T01:00:00.000Z',
    cwd: '/Users/tester/project',
    gitRepo: 'qwen-code',
    gitBranch: 'feat/transcript',
    model: 'qwen-test',
    channel: 'cli',
    promptCount: 1,
    totalTokens: 12,
    filesWritten: 1,
    linesAdded: 2,
    linesRemoved: 0,
    uniqueFiles: [`/Users/tester/${CANARY}.ts`],
  },
};

// 【補足】describe 名は V1 だが、先頭 2 件は V2 と V1 の違い（user ブロックの meta）も扱う。
describe('ExportTranscriptDocumentV1', () => {
  // 【補足】V2: /loop などの自動実行（subtype: 'cron'）で入ったユーザー入力には meta: { source: 'cron' } だけを付け、
  // systemPayload の他の情報（note 等）は出さない。通常入力や goal_runtime には meta を付けない。
  // 最後に、meta に余計なフィールド（timestamp）を足した文書は V2 の検証で拒否されることも確認する。
  it('keeps the persisted trigger source without surrounding metadata', () => {
    const automaticText =
      '/loop 5m retain the trigger presentation in an export';
    const ordinaryText = 'An ordinary human input remains ordinary.';
    const document = createExportTranscriptDocumentV2(
      [
        record('automatic', null, {
          subtype: 'cron',
          message: { role: 'user', parts: [{ text: automaticText }] },
          systemPayload: { displayText: automaticText, note: CANARY },
        }),
        record('ordinary', 'automatic', {
          message: { role: 'user', parts: [{ text: ordinaryText }] },
        }),
        record('goal-runtime', 'ordinary', {
          subtype: 'goal_runtime',
          message: {
            role: 'user',
            parts: [{ text: 'Continue the goal without a cron label' }],
          },
          systemPayload: {
            displayText: 'Continue the goal without a cron label',
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const automatic = document.blocks.find(
      (block) => block.kind === 'user' && block.text === automaticText,
    );
    const ordinary = document.blocks.find(
      (block) => block.kind === 'user' && block.text === ordinaryText,
    );
    const goal = document.blocks.find(
      (block) =>
        block.kind === 'user' &&
        block.text === 'Continue the goal without a cron label',
    );
    if (!automatic || !ordinary || !goal) {
      throw new Error('User projection is missing');
    }
    expect(document.schemaVersion).toBe(2);
    expect(automatic).toMatchObject({ kind: 'user', text: automaticText });
    const metadata = 'meta' in automatic ? automatic.meta : undefined;
    expect(metadata).toEqual({ source: 'cron' });
    expect(goal).not.toHaveProperty('meta');
    expect(ordinary).not.toHaveProperty('meta');
    expect(JSON.stringify(document)).not.toContain(CANARY);
    expect(() =>
      assertExportTranscriptDocumentV2({
        ...document,
        blocks: [{ ...automatic, meta: { source: 'cron', timestamp: 1 } }],
      }),
    ).toThrow();
  });

  // 【補足】V1 は後方互換のため形式を変えない: cron 由来でも meta を付けず、meta を後から足すと V1 検証で拒否される。
  it('preserves the V1 envelope and rejects newly injected metadata', () => {
    const automaticText = '/loop keep the legacy export presentation';
    const document = createExportTranscriptDocumentV1(
      [
        record('legacy-cron', null, {
          subtype: 'cron',
          message: { role: 'user', parts: [{ text: automaticText }] },
          systemPayload: { displayText: automaticText },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const automatic = document.blocks.find(
      (block) => block.kind === 'user' && block.text === automaticText,
    );
    if (!automatic) throw new Error('User projection is missing');
    expect(document.schemaVersion).toBe(1);
    expect(automatic).not.toHaveProperty('meta');
    assertExportTranscriptDocumentV1(document);
    expect(() =>
      assertExportTranscriptDocumentV1({
        ...document,
        blocks: [{ ...automatic, meta: { source: 'cron' } }],
      }),
    ).toThrow();
  });

  // 【補足】Code Mode（exec ツールのスクリプト内から別ツールを呼ぶ仕組み）の内部結果
  // （subtype: 'code_mode_tool_result'）は文書に出さず、外側の exec と直接呼ばれた get_goal だけを
  // tool ブロックにする。内部結果を省くのは仕様どおりなので complete=true・診断なしのまま。
  // 最後の比較は、入力 records を書き換えていない（副作用が無い）ことの確認。
  it('exports a complete outer transcript while retaining raw internal evidence', () => {
    const results = [
      {
        id: 'nested-write',
        name: 'write_file',
        output: CANARY,
        provenance: 'tool_result',
        subtype: 'code_mode_tool_result',
      },
      {
        id: 'nested-goal',
        name: 'get_goal',
        output: CANARY,
        provenance: 'goal_runtime',
        subtype: 'code_mode_tool_result',
      },
      {
        id: 'outer',
        name: 'exec',
        output: 'script finished',
        provenance: 'execution_output',
      },
      {
        id: 'direct-goal',
        name: 'get_goal',
        output: 'direct goal result',
        provenance: 'goal_runtime',
      },
    ];
    const records = [
      record('calls', null, {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'outer',
                name: 'exec',
                args: { source: 'await tools.write_file({})' },
              },
            },
            { functionCall: { id: 'direct-goal', name: 'get_goal', args: {} } },
          ],
        },
      }),
      ...results.map(({ id, name, output, ...options }, index) =>
        record(id, index === 0 ? 'calls' : results[index - 1].id, {
          type: 'tool_result',
          ...options,
          message: {
            role: 'user',
            parts: [{ functionResponse: { id, name, response: { output } } }],
          },
          toolCallResult: {
            callId: id,
            status: 'success',
            resultDisplay:
              id === 'nested-write'
                ? {
                    fileName: 'internal.txt',
                    fileDiff: `@@ -0,0 +1 @@\n+${output}`,
                    originalContent: null,
                    newContent: output,
                  }
                : output,
          },
        }),
      ),
    ];
    const original = JSON.stringify(records);
    const document = createExportTranscriptDocumentV1(
      records,
      sessionData,
      EXPORT_OPTIONS,
    );
    expect(document.metadata).toMatchObject({
      complete: true,
      truncated: false,
    });
    expect(document.diagnostics).toEqual([]);
    expect(
      document.blocks
        .filter((block) => block.kind === 'tool')
        .map((block) => block.toolName),
    ).toEqual(['exec', 'get_goal']);
    expect(JSON.stringify(document)).not.toContain(CANARY);
    expect(JSON.stringify(records)).toBe(original);
  });
  // 【補足】親が存在しない（'missing-parent'）内部結果で鎖が切れた場合、その内部結果自体は非表示でも
  // 「履歴の一部が欠けている」旨の通知は残す（非表示レコードと一緒に欠落の事実まで消さない）。
  it('keeps the history-gap notice when the chain breaks at an internal Code Mode result', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('calls', null, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [{ functionCall: { id: 'outer', name: 'exec', args: {} } }],
          },
        }),
        record('nested', 'missing-parent', {
          type: 'tool_result',
          subtype: 'code_mode_tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'nested',
                  name: 'write_file',
                  response: { output: CANARY },
                },
              },
            ],
          },
        }),
        record('outer-result', 'nested', {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'outer',
                  name: 'exec',
                  response: { output: 'script finished' },
                },
              },
            ],
          },
          toolCallResult: {
            callId: 'outer',
            status: 'success',
            resultDisplay: 'script finished',
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const text = document.blocks
      .flatMap((block) => ('text' in block ? [block.text] : []))
      .join('\n');

    expect(text).toContain(
      'Some earlier messages are unavailable because the saved history is incomplete.',
    );
    expect(JSON.stringify(document)).not.toContain(CANARY);
  });
  // 【補足】許可リスト方式の投影の総合テスト。確認していること:
  // 1. ツール引数の credential、ツール出力、内部レコード（custom_title）の CANARY が出ない
  // 2. ホームパス・生のセッション ID・レコード uuid・ツール呼び出し ID が出ない（ID は不透明な別 ID に置換）
  // 3. rawInput / rawOutput / toolCall などの生データ用フィールドが無い
  // 4. メタデータは projectName（cwd の末尾名）や repository だけで、uniqueFiles は含めない
  // 5. 時刻情報 createdAt は 0 に潰す（いつ作業したかも漏らさない）
  // 6. 除外した内部レコードは diagnostics に 'record_internal_excluded' として件数だけ記録する
  it('projects records through an explicit allowlist without raw leakage', () => {
    const records = [
      record('user-1', null, {
        message: { role: 'user', parts: [{ text: 'Read the file' }] },
      }),
      record('tool-start', 'user-1', {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'read-1',
                name: 'read_file',
                args: {
                  path: '/Users/tester/visible.ts',
                  credential: CANARY,
                },
              },
            },
          ],
        },
      }),
      record('tool-result', 'tool-start', {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'read-1',
                name: 'read_file',
                response: { output: CANARY },
              },
            },
          ],
        },
        toolCallResult: {
          callId: 'read-1',
          resultDisplay: {
            type: 'vision_bridge_notice',
            summary: 'Safe visible result at /Users/tester',
            notice: 'One page converted from C:\\Users\\tester directory.',
          },
        },
      }),
      record('internal', 'tool-result', {
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { title: CANARY },
      }),
    ];

    const document = createExportTranscriptDocumentV1(records, sessionData, {
      rendererVersion: '0.21.11-test.1',
      exportedAt: '2026-08-16T01:00:00.000Z',
      title: 'Synthetic transcript',
    });
    const serialized = JSON.stringify(document);

    expect(serialized).not.toContain(CANARY);
    expect(serialized).not.toContain('/Users/tester');
    expect(serialized).not.toContain('raw-session-id');
    expect(serialized).not.toContain('user-1');
    expect(serialized).not.toContain('read-1');
    expect(serialized).not.toMatch(/"(?:rawInput|rawOutput|toolCall)"/);
    expect(document.metadata).toMatchObject({
      projectName: 'project',
      repository: 'qwen-code',
      complete: true,
      truncated: false,
    });
    expect(document.metadata).not.toHaveProperty('uniqueFiles');
    expect(document.blocks.every((block) => block.createdAt === 0)).toBe(true);
    expect(
      document.blocks.find((block) => block.kind === 'tool'),
    ).toMatchObject({
      preview: { kind: 'file_read', path: 'visible.ts' },
      resultPreview: {
        kind: 'text',
        text: 'Safe visible result at [home]\nOne page converted from [home] directory.',
      },
    });
    expect(document.diagnostics).toContainEqual({
      code: 'record_internal_excluded',
      severity: 'info',
      count: 1,
    });
  });

  // 【補足】ホームパス伏字化のパターン網羅テスト。Unix / Windows / file:// URI / URL エンコード / 大文字小文字違い /
  // `//` や `/./` を含む正規化前の表記 / カンマ区切りの連結 / `..` による遡り / 偽の `[home]` 接頭辞などを
  // すべて `[home]` に置換し、ユーザー名（alice, bob）が残らないことを確認する。
  // data: URI の画像は（中身を壊さないよう）テキストとして書き換えず、'[image omitted: safe]' に置き換える。
  it('redacts home paths from visible text without corrupting image data', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('visible-paths', null, {
          message: {
            role: 'user',
            parts: [
              {
                text: [
                  'Unix /Users/alice/private.txt',
                  'Windows C:\\Users\\alice\\private.txt',
                  'URI file:///Users/alice/private.txt',
                  'Windows URI file:///C:/Users/alice/private.txt',
                  'Hosted URI file://localhost/home/alice/private.txt',
                  'Remote host URI file://host/Users/alice/private.txt',
                  'Encoded host URI file://host/%2Fhome%2Falice%2Fprivate.txt',
                  'HOME=/home/alice/private.txt',
                  'Case variants /users/alice/private.txt /HOME/bob/private.txt',
                  'Normalized /home//alice/private.txt /home/./alice/private.txt',
                  '--dir=/Users/alice/private.txt',
                  'encoded=%2Fhome%2Falice%2Fprivate.txt',
                  'joined=/home/alice/a,/home/bob/b',
                  'traversal=/home/alice/../../etc/passwd',
                  'file traversal=file:///home/alice/..',
                  'nested=/home/alice/home/notes.txt',
                  'forged=[home]/home/alice/private.txt',
                  'redundant=//home/alice/private.txt /./home/bob/private.txt',
                  'mixed=C:\\Users/alice/private.txt /home\\bob/private.txt',
                  'windows dotted=C:\\Users\\.\\alice\\private.txt',
                  '![safe](data:image/png;base64,/home/AA)',
                ].join('\n'),
              },
            ],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const text =
      document.blocks[0]?.kind === 'user' ? document.blocks[0].text : '';

    expect(text).toContain('Unix [home]/private.txt');
    expect(text).toContain('Windows [home]\\private.txt');
    expect(text).toContain('URI file://[home]/private.txt');
    expect(text).toContain('Windows URI file://[home]/private.txt');
    expect(text).toContain('Hosted URI file://[home]/private.txt');
    expect(text).toContain('Remote host URI file://[home]/private.txt');
    expect(text).toContain('Encoded host URI file://[home]/private.txt');
    expect(text).toContain(
      'Case variants [home]/private.txt [home]/private.txt',
    );
    expect(text).toContain('Normalized [home]/private.txt [home]/private.txt');
    expect(text).toContain('[image omitted: safe]');
    expect(text).not.toContain('data:image/png;base64,/home/AA');
    expect(text).not.toContain('/Users/alice');
    expect(text).not.toContain('C:\\Users\\alice');
    expect(text).not.toContain('/home/alice');
    expect(text).not.toContain('%2Fhome%2Falice');
    expect(text).not.toContain('/home/bob');
    expect(text).toContain('joined=[home]/a,[home]/b');
    expect(text).not.toContain('nested=[home]/home/');
    expect(text).not.toContain('forged=[home]/home/');
    expect(text).not.toContain('//home/alice');
    expect(text).not.toContain('/./home/bob');
    expect(text).not.toContain('C:\\Users/alice');
    expect(text).not.toContain('/home\\bob');
    expect(text).not.toContain('Users\\.\\alice');
  });

  // 【補足】検出をすり抜けやすい入口のテスト: 引用符で区切られたユーザー名、URL の直後に続くパス、
  // URL クエリ内のパス（?file=/home/...）、空白を含む Windows ユーザー名など。
  // URL に絡むものはリンクごと省略するため、complete=false と 'url_home_path_omitted' 診断が付く。
  it('redacts delimiter-wrapped, URL-adjacent, and URL-query home path entrances', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('bypass-entrances', null, {
          message: {
            role: 'user',
            parts: [
              {
                text: [
                  'see /home/"alice"/notes',
                  '(https://evil)/home/alice/x',
                  "curl 'http://127.0.0.1:3000/open?file=/home/alice/doc.md'",
                  'Saved output to C:\\Users\\John Smith\\file.txt today',
                  'Visit https://example.com/a,/home/urluser/private.txt now',
                  'Visit https://example.com/a;file:///home/fileuser/private.txt now',
                  'Visit https://example.com/report)/home/parenuser/private.txt now',
                  'see /home/alice/notes',
                ].join('\n'),
              },
            ],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const text =
      document.blocks[0]?.kind === 'user' ? document.blocks[0].text : '';

    expect(text).toContain('[home]');
    expect(text).not.toContain('alice');
    expect(text).not.toContain('John');
    expect(text).not.toContain('Smith');
    expect(text).not.toContain('urluser');
    expect(text).not.toContain('fileuser');
    expect(text).not.toContain('parenuser');
    expect(text).not.toContain('/home/');
    expect(text).not.toContain('%2Fhome');
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'url_home_path_omitted' }),
    );
  });

  // 【補足】`/home/` だけや先頭スラッシュの無い `home/alice/...` も伏字化しつつ、周囲の文章（cd ... && ls）は残す。
  // テキスト全体を '[home path omitted]' に潰すような過剰な処理になっていないことも確認する。
  it('redacts bare and relative home paths without dropping surrounding text', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('bare-home-paths', null, {
          message: {
            role: 'user',
            parts: [{ text: 'cd /home/ && ls\nhome/alice/notes.txt' }],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const text =
      document.blocks[0]?.kind === 'user' ? document.blocks[0].text : '';

    expect(text).toBe('cd [home] && ls\n[home]/notes.txt');
    expect(text).not.toBe('[home path omitted]');
    expect(text).not.toContain('alice');
  });

  // 【補足】it.each は配列の各値で同じテストを繰り返す（%s にその値が入る）。Java の JUnit
  // @ParameterizedTest に相当。`.` や `..` を含む cwd でも正規化してホーム配下と判定し、projectName を '[home]' にする。
  it.each(['/Users/./bob', '/home/../home/alice', 'C:\\Users\\.\\alice'])(
    'redacts a structured home root with dot segments: %s',
    (cwd) => {
      const document = createExportTranscriptDocumentV1(
        [record('structured-dot-path', null)],
        {
          ...sessionData,
          metadata: { ...sessionData.metadata, cwd },
        },
        EXPORT_OPTIONS,
      );

      expect(document.metadata.projectName).toBe('[home]');
    },
  );

  // 【補足】添付ファイル（@attachment:// 参照）の中身はエクスポートに含めないため、文書を不完全扱いにし
  // 'file_attachment_excluded' 警告を付ける（閲覧者が「何か欠けている」と分かるように）。
  it('marks excluded file attachments as incomplete', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('user-file-ref', null, {
          message: {
            role: 'user',
            parts: [{ text: 'check\n\n@attachment:///secret.log' }],
          },
          systemPayload: {
            displayText: 'check\n\n@attachment:///secret.log',
            hookContext: '',
            attachmentReferences: [
              {
                type: 'resource',
                attachmentId: 'secret.log',
                mimeType: 'text/plain',
                size: 6,
              },
            ],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );

    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toContainEqual({
      code: 'file_attachment_excluded',
      severity: 'warning',
      count: 1,
    });
  });

  // 【補足】'/home/a' → '[home]' のように伏字化で文字列が長くなることがある。モデル名などのラベルは
  // 上限 200 文字なので、伏字化の「後」にもう一度長さを切り詰める必要がある（188 + 伏字化後で 200 超になる入力）。
  it('re-caps labels after home-path redaction grows them', () => {
    const document = createExportTranscriptDocumentV1(
      [record('label-growth', null)],
      {
        ...sessionData,
        metadata: {
          ...sessionData.metadata,
          model: `${'m'.repeat(188)}file:/home/a`,
        },
      },
      EXPORT_OPTIONS,
    );

    expect(document.metadata.model).toHaveLength(200);
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toContainEqual({
      code: 'label_sanitized',
      severity: 'warning',
      count: 1,
    });
  });

  // 【補足】ファイル読み取りツールのプレビューはパスのファイル名部分（basename）だけを出す。
  // ホームディレクトリそのもの（/home/alice、file:///home/alice）は '[home]' にし、
  // /tmp 配下のファイル名がたまたまエンコードされた文字列でもそのまま残す（誤検出しない）。
  it('redacts home roots while preserving percent-encoded basenames', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('read-home-root', null, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'read-home',
                  name: 'read_file',
                  args: { path: '/home/alice' },
                },
              },
              {
                functionCall: {
                  id: 'read-literal',
                  name: 'read_file',
                  args: { path: '/tmp/%2Fhome%2Falice%2Fnotes' },
                },
              },
              {
                functionCall: {
                  id: 'read-file-url-home',
                  name: 'read_file',
                  args: { path: 'file:///home/alice' },
                },
              },
            ],
          },
        }),
      ],
      {
        ...sessionData,
        metadata: { ...sessionData.metadata, cwd: '/Users/bob' },
      },
      EXPORT_OPTIONS,
    );

    expect(document.metadata.projectName).toBe('[home]');
    expect(
      document.blocks
        .filter((block) => block.kind === 'tool')
        .map((block) => block.preview),
    ).toEqual([
      { kind: 'file_read', path: '[home]' },
      { kind: 'file_read', path: '%2Fhome%2Falice%2Fnotes' },
      { kind: 'file_read', path: '[home]' },
    ]);
  });

  // 【補足】%2Fhome%2Falice（= /home/alice の URL エンコード）が単語の途中に付いていたり、
  // 不正なエスケープ（'%%'）と隣接していても、例外で止まらずに伏字化できること。
  // 一方 gitRepo の 'owner/%2Fhome%2Falice' は repository 名として扱われ、末尾部分がそのまま残る。
  it('redacts encoded home paths without aborting on token prefixes or invalid escapes', () => {
    const encodedHomePath = '%2Fhome%2Falice';
    const document = createExportTranscriptDocumentV1(
      [
        record('encoded-home-paths', null, {
          message: {
            role: 'user',
            parts: [
              {
                text: [
                  `prefixed=foo${encodedHomePath}`,
                  `nested=logpath${encodedHomePath}%2Fnotes.txt`,
                  'windows=abc%2FUsers%2Fbob',
                  `assignment=DIR%3D${encodedHomePath}`,
                  'leading=%%2Fhome%2Falice',
                  `invalid=x=${encodedHomePath}%%`,
                ].join('\n'),
              },
            ],
          },
        }),
      ],
      {
        ...sessionData,
        metadata: {
          ...sessionData.metadata,
          gitRepo: `owner/${encodedHomePath}`,
        },
      },
      EXPORT_OPTIONS,
    );
    const text =
      document.blocks[0]?.kind === 'user' ? document.blocks[0].text : '';

    expect(text).toContain('prefixed=foo[home]');
    expect(text).toContain('nested=logpath[home]');
    expect(text).toContain('windows=abc[home]');
    expect(text).toContain('assignment=DIR=[home]');
    expect(text).toContain('leading=%[home]');
    expect(text).toContain('invalid=x=[home]');
    expect(text).not.toContain(encodedHomePath);
    expect(text).not.toContain('%2FUsers%2Fbob');
    expect(document.metadata.repository).toBe(encodedHomePath);
  });

  // 【補足】/usr/home や /export/home（一部の Unix 系 OS のホーム配置）や UNC 風のパスでも、
  // ホーム配下の cwd なら projectName を '[home]' にする（ユーザー名をプロジェクト名として出さない）。
  it('redacts nested home layouts in projectName', () => {
    for (const cwd of [
      '/usr/home/alice',
      '/export/home/alice',
      '\\server\\home\\alice',
    ]) {
      const document = createExportTranscriptDocumentV1(
        [
          record('nested-home', null, {
            message: {
              role: 'user',
              parts: [{ text: 'nested home probe' }],
            },
          }),
        ],
        {
          ...sessionData,
          metadata: { ...sessionData.metadata, cwd },
        },
        EXPORT_OPTIONS,
      );
      expect(document.metadata.projectName).toBe('[home]');
    }
  });

  // 【補足】URL デコードは無限に繰り返せない（処理時間の上限がある）ため、デコード回数には上限がある。
  // 4 重にエンコードされたパスは上限内で中身を確定できないので、「安全側に倒して（fail closed）」
  // テキスト全体を '[encoded content omitted]' に置き換え、'encoded_content_omitted' 警告を付ける。
  it('fails closed when encoded home paths exceed the decode-pass limit', () => {
    const encodeLayers = (value: string, count: number) => {
      let encoded = value;
      for (let index = 0; index < count; index += 1) {
        encoded = encodeURIComponent(encoded);
      }
      return encoded;
    };
    const unix = encodeLayers('/home/alice/private.txt', 4);
    const windows = encodeLayers('C:\\Users\\bob\\private.txt', 4);
    const document = createExportTranscriptDocumentV1(
      [
        record('deeply-encoded-home-paths', null, {
          message: {
            role: 'user',
            parts: [{ text: `Unix ${unix}\nWindows ${windows}` }],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const text =
      document.blocks[0]?.kind === 'user' ? document.blocks[0].text : '';

    expect(text).not.toContain(unix);
    expect(text).not.toContain(windows);
    expect(text).not.toContain('alice');
    expect(text).not.toContain('bob');
    expect(text).toBe('[encoded content omitted]');
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toContainEqual({
      code: 'encoded_content_omitted',
      severity: 'warning',
      count: 1,
    });
  });

  // 【補足】中身が無害な文字列でも、上限回数のデコードで収束しなければ「判定不能」として同様に省略する
  // （中身を見ずに判断するので、ホームパスかどうかに関係なく同じ扱いになる）。
  it('marks nonconvergent encoded text incomplete without a home path', () => {
    let encoded = 'ordinary text';
    for (let index = 0; index < 4; index += 1) {
      encoded = encodeURIComponent(encoded);
    }
    const document = createExportTranscriptDocumentV1(
      [
        record('deeply-encoded-text', null, {
          message: { role: 'user', parts: [{ text: encoded }] },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );

    expect(document.blocks[0]).toMatchObject({
      kind: 'user',
      text: '[encoded content omitted]',
    });
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toContainEqual({
      code: 'encoded_content_omitted',
      severity: 'warning',
      count: 1,
    });
  });

  // 【補足】一部だけエンコードしたパス（/home%2Falice, /hom%65/alice）や、data: URI の直後にくっつけたパスなど、
  // 「平文とエンコードの境界」や「画像データとの境界」をまたいで検出を回避しようとする入力も伏字化されること。
  it('redacts home paths split across literal and encoded text boundaries', () => {
    const payloads = [
      '/home%2Falice/private.txt',
      '/Users%2Falice/private.txt',
      '/home%5Calice/private.txt',
      '/hom%65/alice/private.txt',
      'data:image/png;base64,QUJD/home/alice/private.txt',
      '![x](data:image/png;base64,iVBORw0KGgo=)/home/alice/private.txt',
    ];
    const document = createExportTranscriptDocumentV1(
      [
        record('split-encoded-home-paths', null, {
          message: {
            role: 'user',
            parts: [{ text: payloads.join('\n') }],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const text =
      document.blocks[0]?.kind === 'user' ? document.blocks[0].text : '';

    for (const payload of payloads) expect(text).not.toContain(payload);
    expect(text).not.toContain('alice');
  });

  // 【補足】Qwen Code 標準の edit ツールの引数（file_path / old_string / new_string）を、
  // 文書の 'file_diff' プレビュー（ファイル名と変更前後のテキスト）に変換できること。
  // 結果表示は詳細を出さず 'File change applied' という固定文言にし、文書は complete のまま。
  it('exports qwen-native edit args as a complete file diff', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('edit-user', null),
        record('edit-start', 'edit-user', {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'edit-native',
                  name: 'edit',
                  args: {
                    file_path: '/workspace/project/src/index.ts',
                    old_string: 'const value = 1;',
                    new_string: 'const value = 2;',
                  },
                },
              },
            ],
          },
        }),
        record('edit-result', 'edit-start', {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'edit-native',
                  name: 'edit',
                  response: { output: 'Edit applied' },
                },
              },
            ],
          },
          toolCallResult: {
            callId: 'edit-native',
            status: 'success',
            resultDisplay: {
              fileName: 'src/index.ts',
              originalContent: 'const value = 1;',
              newContent: 'const value = 2;',
              fileDiff: '-const value = 1;\n+const value = 2;',
            },
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const edit = document.blocks.find(
      (block) => block.kind === 'tool' && block.toolName === 'edit',
    );

    expect(edit).toMatchObject({
      preview: {
        kind: 'file_diff',
        path: 'index.ts',
        oldText: 'const value = 1;',
        newText: 'const value = 2;',
      },
      resultPreview: { kind: 'text', text: 'File change applied' },
    });
    expect(document.metadata).toMatchObject({
      complete: true,
      truncated: false,
    });
    expect(document.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: 'tool_result_presentation_missing' }),
    );
  });

  // 【補足】誤検出の防止: https://example.com/.../home/alice/... のようなリモート URL のパスは
  // ローカルのホームディレクトリではないので、本文でも web_fetch のプレビューでも書き換えずに残す。
  it('does not treat remote URL paths as local home paths', () => {
    const urls = [
      'https://example.com./home/alice/notes.txt',
      'https://[::1]/home/alice/notes.txt',
      'https://example.com/report(2026)/home/alice/notes.txt',
      'https://example.com/a%2Fhome%2Falice/notes',
      'https://example.com/a%252Fhome%252Falice/notes',
      'https://example.com/report%282026%29/home/alice/notes.txt',
    ];
    const document = createExportTranscriptDocumentV1(
      [
        record('remote-url-text', null, {
          message: {
            role: 'user',
            parts: [{ text: urls.join('\n') }],
          },
        }),
        record('remote-url-tools', 'remote-url-text', {
          type: 'assistant',
          message: {
            role: 'model',
            parts: urls.map((url, index) => ({
              functionCall: {
                id: `fetch-${index}`,
                name: 'web_fetch',
                args: { url },
              },
            })),
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const text =
      document.blocks[0]?.kind === 'user' ? document.blocks[0].text : '';
    const fetchUrls = document.blocks.flatMap((block) =>
      block.kind === 'tool' && block.preview.kind === 'web_fetch'
        ? [block.preview.url]
        : [],
    );

    expect(text).toBe(urls.join('\n'));
    expect(fetchUrls).toEqual(urls);
  });

  // 【補足】逆に、ユーザー情報部（@ の前）にエンコードしたホームパスを隠した URL や、ホスト名の無い
  // http:///home/... のような URL は、ローカルパスの偽装とみなしてリンクごと '[link omitted]' にする。
  // さらに、その URL を手で文書に戻すと assert 側でも 'home_path_forbidden' で拒否される（二重の防御）。
  it.each([
    'https://%2Fhome%2Falice@evil.com/x',
    'https://%252Fhome%252Falice@evil.com/x',
    'https://example.com/a%3Ffile=%2Fhome%2Falice/notes',
    'http:///home/alice/secret.txt',
    'https:///Users/alice/Desktop/key.pem',
  ])('omits encoded or authority-less home URLs: %s', (url) => {
    const document = createExportTranscriptDocumentV1(
      [
        record('unsafe-url', null, {
          message: { role: 'user', parts: [{ text: `See ${url}` }] },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );

    expect(document.blocks[0]).toMatchObject({
      kind: 'user',
      text: 'See [link omitted]',
    });
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toContainEqual({
      code: 'url_home_path_omitted',
      severity: 'warning',
      count: 1,
    });
    expect(() =>
      assertExportTranscriptDocumentV1({
        ...document,
        blocks: [{ ...document.blocks[0], text: url }],
      }),
    ).toThrowError('home_path_forbidden');
  });

  // 【補足】URL 内の多重エンコード（%25252520）もデコード上限で判定できなければ、リンクを省略して不完全扱いにする。
  it('marks undecidable URL encodings incomplete at the decode-pass limit', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('deep-url-encoding', null, {
          message: {
            role: 'user',
            parts: [{ text: 'https://example.com/ordinary%25252520text' }],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );

    expect(document.blocks[0]).toMatchObject({ text: '[link omitted]' });
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toContainEqual({
      code: 'url_home_path_omitted',
      severity: 'warning',
      count: 1,
    });
  });

  // 【補足】性能（DoS 対策）のテスト。'/' を大量に連ねた入力で、区切り文字の繰り返しチェックが
  // 二乗オーダー等に膨らまず、1 秒の予算内に終わることを確認する。poolMultiplier は CI の並列実行で
  // 遅くなる分を見込んだ許容倍率（test-utils/latency-budget.ts）。伏字化の結果自体も正しいことを併せて確認する。
  it('bounds repeated-separator checks in decoded URL authorities', () => {
    const separators = '/'.repeat(30);
    const input = record('repeated-separators', null, {
      message: {
        role: 'user',
        parts: [
          {
            text: [
              `https://${encodeURIComponent(separators)}@example.com/x`,
              `${separators}home/alice/notes`,
              `${separators}ordinary`,
            ].join('\n'),
          },
        ],
      },
    });
    const startedAt = Date.now();
    const document = createExportTranscriptDocumentV1(
      [input],
      sessionData,
      EXPORT_OPTIONS,
    );
    expectWithinLatencyBudget(Date.now() - startedAt, 1000, {
      poolMultiplier: 20,
    });

    const serialized = JSON.stringify(document);
    expect(serialized).not.toContain('alice');
    expect(serialized).toContain('ordinary');
  });

  // 【補足】画像の MIME タイプを名乗っていても、base64 の中身が PNG/JPEG/WebP のファイル署名
  // （マジックナンバー）で始まらなければ画像として扱わない。偽画像に文字列（ここではホームパス）を隠して
  // 持ち出す手口を防ぐ。添付画像（inlineData）と画像生成ツールのサムネイル URL の両方を確認し、
  // assert 側でも 'raster_budget_exceeded' / 'invalid_thumbnail_image' で拒否されることを確かめる。
  it.each(['image/png', 'image/jpeg', 'image/webp'])(
    'rejects a base64 payload without its declared %s signature',
    (mimeType) => {
      const data = '/Users/alice';
      const document = createExportTranscriptDocumentV1(
        [
          record('fake-image', null, {
            message: {
              role: 'user',
              parts: [{ inlineData: { mimeType, data } }],
            },
          }),
          record('fake-thumbnail', 'fake-image', {
            type: 'assistant',
            message: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'image-tool',
                    name: 'dalle3_generate',
                    args: {
                      prompt: 'Image',
                      thumbnailUrl: `data:${mimeType};base64,${data}`,
                    },
                  },
                },
              ],
            },
          }),
        ],
        sessionData,
        EXPORT_OPTIONS,
      );

      expect(JSON.stringify(document)).not.toContain(data);
      expect(document.blocks[0]).not.toHaveProperty('images');
      expect(document.blocks[1]).not.toHaveProperty('preview.thumbnailUrl');
      expect(document.metadata).toMatchObject({
        complete: false,
        truncated: true,
      });
      expect(document.diagnostics).toContainEqual(
        expect.objectContaining({ code: 'image_budget_or_animation_rejected' }),
      );
      expect(() =>
        assertExportTranscriptDocumentV1({
          ...document,
          blocks: [{ ...document.blocks[0], images: [{ mimeType, data }] }],
        }),
      ).toThrowError('raster_budget_exceeded');
      expect(() =>
        assertExportTranscriptDocumentV1({
          ...document,
          blocks: [
            {
              ...document.blocks[1],
              preview: {
                kind: 'image_generation',
                prompt: 'Image',
                thumbnailUrl: `data:${mimeType};base64,${data}`,
              },
            },
          ],
        }),
      ).toThrowError('invalid_thumbnail_image');
    },
  );

  // 【補足】正しい署名を持つ画像は受け入れる（complete のまま）。また base64 の画像データを
  // テキストとしてホームパス検査しない（'/9j/' のような base64 の並びを誤ってパスと判定しない）。
  // 署名が不正な Markdown 内の data: 画像は assert で 'invalid_markdown_image' として拒否される。
  it.each([
    ['image/png', 'iVBORw0KGgo='],
    ['image/jpeg', '/9j/'],
    ['image/webp', 'UklGRgAAAABXRUJQ'],
  ])(
    'checks %s signatures without scanning binary data as text',
    (mimeType, data) => {
      const document = createExportTranscriptDocumentV1(
        [
          record('raster-signatures', null, {
            message: {
              role: 'user',
              parts: [
                { text: `![image](data:${mimeType};base64,${data})` },
                { inlineData: { mimeType, data } },
              ],
            },
          }),
        ],
        sessionData,
        EXPORT_OPTIONS,
      );
      expect(document.blocks[0]).toMatchObject({
        images: [{ mimeType, data }],
      });
      expect(document.metadata).toMatchObject({
        complete: true,
        truncated: false,
      });
      expect(() =>
        assertExportTranscriptDocumentV1({
          ...document,
          blocks: [
            {
              ...document.blocks[0],
              text: `![fake](data:${mimeType};base64,QUJD)`,
            },
          ],
        }),
      ).toThrowError('invalid_markdown_image');
    },
  );

  // 【補足】URL パーサーは 'http:///home/...' や改行入りの URL を「正規化」してホスト名を補ってしまうことがある。
  // 正規化の前にホスト名（authority）の欠落を検出して拒否し、repository を '[link omitted]' にする。
  it.each([
    'http:///home/alice/secret.txt?download=1',
    'http:/home/alice/secret.txt?download=1',
    'https:\n///home/alice/secret.txt?download=1',
  ])('rejects a missing authority before URL normalization: %s', (url) => {
    const document = createExportTranscriptDocumentV1(
      [record('empty-authority', null)],
      {
        ...sessionData,
        metadata: { ...sessionData.metadata, gitRepo: url },
      },
      EXPORT_OPTIONS,
    );

    expect(document.metadata.repository).toBe('[link omitted]');
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toContainEqual({
      code: 'url_rejected',
      severity: 'warning',
      count: 1,
    });
  });

  // 【補足】Markdown リンク内やリポジトリ URL 内の括弧付きリモートパスも、ローカルパスと誤認せずにそのまま残す。
  it('preserves parenthesized remote home paths in Markdown and repository URLs', () => {
    const url = 'https://example.com/report(2026)/home/alice/notes.txt';
    const markdown = `[report](${url})`;
    const document = createExportTranscriptDocumentV1(
      [
        record('remote-markdown-url', null, {
          message: { role: 'user', parts: [{ text: markdown }] },
        }),
      ],
      {
        ...sessionData,
        metadata: { ...sessionData.metadata, gitRepo: url },
      },
      EXPORT_OPTIONS,
    );

    expect(document.blocks[0]).toMatchObject({ kind: 'user', text: markdown });
    expect(document.metadata.repository).toBe(url);
  });

  // 【補足】会話の鎖の途中に非表示のシステム記録（turn_result）が挟まっていても、それを除外したことで
  // 鎖が切れたと誤判定せず、両ターンの発言を表示し、履歴欠落（history_gap）の通知も出さないこと。
  it('preserves visible turns across excluded causal system records', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('turn-1-user', null, {
          message: { role: 'user', parts: [{ text: 'TURN1_USER' }] },
        }),
        record('turn-1-assistant', 'turn-1-user', {
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'TURN1_ASSISTANT' }] },
        }),
        record('turn-result', 'turn-1-assistant', {
          type: 'system',
          subtype: 'turn_result',
          systemPayload: { status: 'completed' },
        }),
        record('turn-2-user', 'turn-result', {
          message: { role: 'user', parts: [{ text: 'TURN2_USER' }] },
        }),
        record('turn-2-assistant', 'turn-2-user', {
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'TURN2_ASSISTANT' }] },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const text = document.blocks
      .flatMap((block) => ('text' in block ? [block.text] : []))
      .join('\n');

    expect(text).toContain('TURN1_USER');
    expect(text).toContain('TURN1_ASSISTANT');
    expect(text).toContain('TURN2_USER');
    expect(text).toContain('TURN2_ASSISTANT');
    expect(text).not.toContain('saved history is incomplete');
    expect(document.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: 'history_gap' }),
    );
  });

  // 【補足】/summary などスラッシュコマンドの結果として画面に出た出力は、システム記録経由でも文書に含める。
  it('preserves visible slash-command output', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('slash-result', null, {
          type: 'system',
          subtype: 'slash_command',
          systemPayload: {
            phase: 'result',
            rawCommand: '/summary',
            outputHistoryItems: [
              { type: 'assistant', text: 'SLASH_VISIBLE_OUTPUT' },
            ],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );

    expect(
      document.blocks.some(
        (block) =>
          'text' in block && block.text.includes('SLASH_VISIBLE_OUTPUT'),
      ),
    ).toBe(true);
    expect(document.metadata.complete).toBe(true);
  });

  // 【補足】cwd がドライブのルート（'C:\'）で末尾のディレクトリ名が取れない場合も、例外にせず '[path]' にする。
  it('sanitizes Windows drive-root metadata instead of aborting', () => {
    const document = createExportTranscriptDocumentV1(
      [],
      { ...sessionData, metadata: { ...sessionData.metadata, cwd: 'C:\\' } },
      EXPORT_OPTIONS,
    );

    expect(document.metadata.projectName).toBe('[path]');
  });

  // 【補足】ツール引数はモデルが生成するので型や値域がおかしいことがある（制御文字だけのヘッダー、
  // 負数や小数の行範囲など）。スキーマ検証で文書全体が失敗しないよう、プレビュー生成の段階で
  // 不正な項目を落とし（header, origin）、値を補正（range [-5, 1.5] → [0, 1]）しておくこと。
  it('sanitizes typed preview fields before schema validation', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('preview-tools', null, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'ask-1',
                  name: 'ask_user_question',
                  args: {
                    questions: [
                      {
                        header: '\u0001',
                        question: 'Continue?',
                        options: [],
                      },
                    ],
                  },
                },
              },
              {
                functionCall: {
                  id: 'read-1',
                  name: 'read_file',
                  args: { file_path: 'source.ts', lineRange: [-5, 1.5] },
                },
              },
              {
                functionCall: {
                  id: 'code-1',
                  name: 'exec_code',
                  args: { code: 'print(1)', origin: '\u0001' },
                },
              },
            ],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const previews = document.blocks.flatMap((block) =>
      block.kind === 'tool' ? [block.preview] : [],
    );

    expect(previews).toContainEqual({
      kind: 'ask_user_question',
      questions: [{ question: 'Continue?', options: [], raw: null }],
    });
    expect(previews).toContainEqual({
      kind: 'file_read',
      path: 'source.ts',
      range: [0, 1],
    });
    expect(previews).toContainEqual({ kind: 'code_block', code: 'print(1)' });
  });

  // 【補足】シェルコマンドのプレビュー内の URL から、ユーザー名:パスワード部とクエリ（token=...）を取り除く。
  it('strips URL credentials embedded in command previews', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('shell-cmd', null, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'shell-1',
                  name: 'run_shell_command',
                  args: {
                    command:
                      'curl https://user:password@example.test/file?token=secret',
                  },
                },
              },
            ],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const serialized = JSON.stringify(document);

    expect(serialized).toContain('https://example.test/file');
    expect(serialized).not.toContain('password');
    expect(serialized).not.toContain('token=secret');
  });

  // 【補足】'/\evil.example/file' はブラウザによっては '//evil.example/file'（別ホストへのリンク）と解釈される。
  // そのようなリンク先は除去し、リンクテキスト 'download' だけを残して不完全扱いにする。
  it('rejects backslash authority Markdown destinations', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('unsafe-link', null, {
          message: {
            role: 'user',
            parts: [{ text: '[download](/\\evil.example/file)' }],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const text =
      document.blocks[0]?.kind === 'user' ? document.blocks[0].text : '';

    expect(text).toBe('download');
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
  });

  // 【補足】リッチ描画タスク（ハイライトや mermaid 図など、ブラウザ側で重い処理をするコードブロック）は
  // 文書全体で maxRichRenderTasks（100）件までだが、```text のプレーンなコードブロックは数えない。
  // 上限 + 1 件の text ブロックでも格下げ（source fallback）や診断が発生しないことを確認する。
  it('does not charge plain text fences as rich render tasks', () => {
    const content = Array.from(
      { length: EXPORT_TRANSCRIPT_LIMITS_V1.maxRichRenderTasks + 1 },
      (_, index) => `\`\`\`text\nplain-${index}\n\`\`\``,
    ).join('\n');
    const document = createExportTranscriptDocumentV1(
      [
        record('plain-fences', null, {
          message: { role: 'user', parts: [{ text: content }] },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const text =
      document.blocks[0]?.kind === 'user' ? document.blocks[0].text : '';

    expect(text).not.toContain('source fallback');
    expect(document.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: 'rich_render_budget_exceeded' }),
    );
  });

  // 【補足】HTML の <script> に埋め込む際、'<' は '<' のように 6 バイトへエスケープされ膨らむ。
  // '<' だらけのテキストと最大サイズ近い画像を大量に入れ、エスケープ後のサイズが maxEnvelopeBytes（32MB）を
  // 超える状況を作る。例外で止めず、ブロックを削って上限内に収め、'envelope_budget_exceeded' を記録すること。
  it('degrades instead of aborting when JSON escaping exceeds the envelope', () => {
    const raster =
      'iVBORw0KGgoA' +
      'A'.repeat(
        Math.floor(EXPORT_TRANSCRIPT_LIMITS_V1.maxRasterBytes / 3) * 4 - 12,
      );
    const escapeDenseText = '<'.repeat(100_000);
    const records = Array.from({ length: 75 }, (_, index) =>
      record(
        `large-envelope-${index}`,
        index === 0 ? null : `large-envelope-${index - 1}`,
        {
          type: index % 2 === 0 ? 'user' : 'assistant',
          message: {
            role: index % 2 === 0 ? 'user' : 'model',
            parts:
              index === 0
                ? [
                    { text: escapeDenseText },
                    { inlineData: { mimeType: 'image/png', data: raster } },
                    { inlineData: { mimeType: 'image/png', data: raster } },
                  ]
                : [{ text: escapeDenseText }],
          },
        },
      ),
    );
    const document = createExportTranscriptDocumentV1(records, sessionData, {
      rendererVersion: '0.21.11-test.1',
      exportedAt: '2026-08-16T01:00:00.000Z',
    });

    expect(
      new TextEncoder().encode(
        escapeJsonForHtmlScriptData(JSON.stringify(document)),
      ).byteLength,
    ).toBeLessThanOrEqual(EXPORT_TRANSCRIPT_LIMITS_V1.maxEnvelopeBytes);
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'envelope_budget_exceeded' }),
    );
  });

  // 【補足】シェルの構造化結果（type: 'shell_result'）からは表示用の text だけを取り出してホームパスを伏字化し、
  // pid や directory などの詳細、およびモデルに返した別の出力（'Different legacy envelope'）は出さない。
  it('keeps structured shell fallback text in the HTML document safe preview', () => {
    const text = 'Health check complete\nSaved under /Users/alice/project';
    const document = createExportTranscriptDocumentV1(
      [
        record('shell-start', null, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'shell-1',
                  name: 'run_shell_command',
                  args: { command: 'true' },
                },
              },
            ],
          },
        }),
        record('shell-result', 'shell-start', {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'shell-1',
                  name: 'run_shell_command',
                  response: { output: 'Different legacy envelope' },
                },
              },
            ],
          },
          toolCallResult: {
            callId: 'shell-1',
            resultDisplay: {
              type: 'shell_result',
              version: 1,
              text,
              output: 'Health check complete',
              directory: '/Users/alice/project',
              exitCode: 0,
              signal: null,
              pid: 42,
              error: null,
              outcome: 'completed',
              notices: [],
              truncated: false,
              outputFiles: [],
            },
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const tool = document.blocks.find((block) => block.kind === 'tool');
    expect(tool?.resultPreview).toEqual({
      kind: 'text',
      text: 'Health check complete\nSaved under [home]/project',
    });
    expect(JSON.stringify(document)).not.toContain('Different legacy envelope');
    expect(() => assertExportTranscriptDocumentV1(document)).not.toThrow();
  });

  // 【補足】ask_user_question（モデルがユーザーに質問するツール）の回答は、question / answer だけを
  // 許可リストで抜き出す（secret のような未知フィールドは捨てる）。structuredClone で複製した文書に
  // secret を足すと assert で拒否されることも確認する（スキーマが余計なプロパティを許さない）。
  it('exports structured question answers through the safe preview allowlist', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('tool-start', null, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'ask-1',
                  name: 'ask_user_question',
                  args: { questions: [] },
                },
              },
            ],
          },
        }),
        record('tool-result', 'tool-start', {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'ask-1',
                  name: 'ask_user_question',
                  response: { output: 'Question A: first\n**B**: embedded' },
                },
              },
            ],
          },
          toolCallResult: {
            callId: 'ask-1',
            resultDisplay: {
              type: 'ask_user_question_answers',
              text: 'Question A: first\n**B**: embedded',
              answers: [
                {
                  question: 'Read /Users/alice/example.ts?',
                  answer: 'first\n**B**: embedded',
                  secret: CANARY,
                },
              ],
              secret: CANARY,
            },
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const tool = document.blocks.find((block) => block.kind === 'tool');
    expect(tool?.resultPreview).toEqual({
      kind: 'question_answers',
      text: 'Question A: first\n**B**: embedded',
      answers: [
        {
          question: 'Read [home]/example.ts?',
          answer: 'first\n**B**: embedded',
        },
      ],
    });
    expect(JSON.stringify(document)).not.toContain(CANARY);
    expect(() => assertExportTranscriptDocumentV1(document)).not.toThrow();
    const invalid = structuredClone(document);
    const invalidTool = invalid.blocks.find((block) => block.kind === 'tool');
    Object.assign(invalidTool!.resultPreview!, { secret: CANARY });
    expect(() => assertExportTranscriptDocumentV1(invalid)).toThrow();
  });

  // 【補足】ツール結果が大きすぎて安全なプレビューを作れない場合、結果を '[tool result omitted from export]' に置き換え、
  // 'tool_result_presentation_missing'（severity: error）を記録する。成功したツールの結果が黙って消えるのを防ぐ。
  it('degrades a completed tool when its safe result preview is unavailable', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('tool-start', null, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'large-result',
                  name: 'read_file',
                  args: { path: 'large.txt' },
                },
              },
            ],
          },
        }),
        record('tool-result', 'tool-start', {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'large-result',
                  name: 'read_file',
                  response: { output: 'x'.repeat(100_001) },
                },
              },
            ],
          },
          toolCallResult: {
            callId: 'large-result',
            resultDisplay: 'x'.repeat(100_001),
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const tool = document.blocks.find((block) => block.kind === 'tool');

    expect(tool?.resultPreview).toEqual({
      kind: 'text',
      text: '[tool result omitted from export]',
    });
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toContainEqual({
      code: 'tool_result_presentation_missing',
      severity: 'error',
      count: 1,
    });
  });

  // 【補足】TODO・計画（plan）・依存関係（blockedBy）・サブエージェント委譲の ID は内部の生 ID を出さず、
  // 'todo-…' 'plan-…' 'tool-call-…' のような不透明 ID に置き換える。ただし参照関係（blockedBy が指す先など）は
  // 置換後の ID 同士で保たれる必要がある。
  it('rewrites todo, plan, dependency, and delegation references opaquely', () => {
    const nativeTodoId = `todo-${CANARY}`;
    const nativeDependencyId = `dependency-${CANARY}`;
    const nativePlanId = `plan-${CANARY}`;
    const nativeParentDelegationId = `parent-${CANARY}`;
    const document = createExportTranscriptDocumentV1(
      [
        record('todo-tool', null, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'todo-call',
                  name: 'todo_write',
                  args: {
                    entries: [
                      {
                        content: 'Safe todo',
                        status: 'completed',
                        _meta: {
                          qwenTodo: {
                            id: nativeTodoId,
                            blockedBy: [nativeDependencyId],
                          },
                        },
                      },
                    ],
                    plan: { id: nativePlanId, revision: 1 },
                  },
                },
              },
            ],
          },
        }),
        record('todo-result', 'todo-tool', {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'todo-call',
                  name: 'todo_write',
                  response: { output: 'Todo completed' },
                },
              },
            ],
          },
          toolCallResult: {
            callId: 'todo-call',
            resultDisplay: {
              type: 'todo_list',
              planId: nativePlanId,
              todos: [
                {
                  id: nativeTodoId,
                  content: 'Safe todo',
                  status: 'completed',
                  blockedBy: [nativeDependencyId],
                },
              ],
            },
          },
        }),
        record('delegation-tool', 'todo-result', {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'delegation-call',
                  name: 'Task',
                  args: {
                    agentName: 'reviewer',
                    task: 'Review safely',
                    parentDelegationId: nativeParentDelegationId,
                  },
                },
              },
            ],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const serialized = JSON.stringify(document);
    const todoTool = document.blocks.find(
      (block) =>
        block.kind === 'tool' && block.resultPreview?.kind === 'todo_list',
    );
    const delegationTool = document.blocks.find(
      (block) =>
        block.kind === 'tool' && block.preview.kind === 'subagent_delegation',
    );

    expect(serialized).not.toContain(CANARY);
    expect(todoTool?.kind).toBe('tool');
    expect(delegationTool?.kind).toBe('tool');
    if (todoTool?.kind !== 'tool' || delegationTool?.kind !== 'tool') {
      throw new Error('Expected projected tool blocks.');
    }
    expect(todoTool.resultPreview).toMatchObject({
      kind: 'todo_list',
      entries: [
        {
          id: expect.stringMatching(/^todo-/),
          blockedBy: [expect.stringMatching(/^todo-/)],
        },
      ],
      planId: expect.stringMatching(/^plan-/),
    });
    expect(delegationTool.preview).toMatchObject({
      kind: 'subagent_delegation',
      parentDelegationId: expect.stringMatching(/^tool-call-/),
    });
  });

  // 【補足】1001 件の TODO は配列上限 1000 件に切り詰め、truncated: true と 'todo_preview_truncated' を付ける。
  // 切り詰め後のプレビューがスキーマを広げずに（新フィールドを足さずに）検証を通ることも確認する。
  it('exports a truncated todo preview without widening the schema', () => {
    const entries = Array.from({ length: 1_001 }, (_, index) => ({
      content: `Task ${index}`,
      status: 'pending',
    }));
    const document = createExportTranscriptDocumentV1(
      [
        record('todo-tool', null, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'todo-call',
                  name: 'todo_write',
                  args: {
                    entries,
                  },
                },
              },
            ],
          },
        }),
        record('todo-result', 'todo-tool', {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'todo-call',
                  name: 'todo_write',
                  response: { output: 'Todo list saved' },
                },
              },
            ],
          },
          toolCallResult: {
            callId: 'todo-call',
            resultDisplay: { type: 'todo_list', todos: entries },
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const tool = document.blocks.find(
      (block) =>
        block.kind === 'tool' && block.resultPreview?.kind === 'todo_list',
    );
    if (tool?.kind !== 'tool' || tool.resultPreview?.kind !== 'todo_list') {
      throw new Error('Expected a projected todo result.');
    }

    expect(tool.resultPreview).toMatchObject({
      kind: 'todo_list',
      truncated: true,
    });
    expect(tool.resultPreview.entries).toHaveLength(1_000);
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toContainEqual({
      code: 'todo_preview_truncated',
      severity: 'warning',
      count: 1,
    });
    const validationCandidate = {
      ...document,
      blocks: document.blocks.map((block) =>
        block === tool ? { ...block, preview: tool.resultPreview } : block,
      ),
    };
    expect(() =>
      assertExportTranscriptDocumentV1(validationCandidate),
    ).not.toThrow();
  });

  // 【補足】classifyPermissionResolutionForExport() は、ツール実行許可ダイアログの結果
  // （'selected:<optionId>' / 'deny' / 'cancel' / 'timeout' など）を approved / rejected / cancelled /
  // expired / resolved の固定値に縮約する。選択肢 ID 自体は出さない。選択肢一覧に無い ID は判定できないので
  // 'resolved' + lossy: true（情報が失われた印）とする。選択肢の raw.kind が reject 系なら rejected になる。
  it('reduces permission outcomes to safe terminal states', () => {
    const nativeOptionId = `allow-${CANARY}`;
    const options = [
      {
        optionId: nativeOptionId,
        label: 'Allow once',
        raw: { kind: 'allow_once', credential: CANARY },
      },
    ];

    const approved = classifyPermissionResolutionForExport(
      `selected:${nativeOptionId}`,
      options,
    );
    const unknown = classifyPermissionResolutionForExport(
      `selected:missing-${CANARY}`,
      options,
    );
    const terminalCases = [
      ['deny', 'rejected'],
      ['reject_always', 'rejected'],
      ['cancel', 'cancelled'],
      ['timeout', 'expired'],
    ] as const;

    expect(approved).toEqual({ value: 'approved', lossy: false });
    expect(unknown).toEqual({ value: 'resolved', lossy: true });
    for (const [input, value] of terminalCases) {
      expect(classifyPermissionResolutionForExport(input, options)).toEqual({
        value,
        lossy: false,
      });
    }
    expect(
      classifyPermissionResolutionForExport('selected:reject', [
        {
          optionId: 'reject',
          label: 'Reject',
          raw: { kind: 'reject_always' },
        },
      ]),
    ).toEqual({ value: 'rejected', lossy: false });
    expect(JSON.stringify({ approved, unknown })).not.toContain(CANARY);
  });

  // 【補足】テキスト予算のテスト（前半と後半の 2 部構成）:
  // 1. 1 項目の上限（maxTextBytes = 400KB）を超える edit 引数（全角 15 万文字 ≒ 450KB）は
  //    '[content omitted: export text budget exceeded]' に置換され、後続のブロックは残る。
  // 2. 10 万文字 × 100 件で文書全体の可視テキスト上限（8MB）を超えさせ、合計が上限内に収まることを確認する。
  it('marks visible text budget degradation before rendering', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('user-large', null),
        record('large', 'user-large', {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'edit-large',
                  name: 'edit',
                  args: {
                    path: '/Users/tester/large.ts',
                    oldText: '中'.repeat(150_000),
                    newText: 'small',
                  },
                },
              },
            ],
          },
        }),
        record('after-large', 'large', {
          message: {
            role: 'user',
            parts: [{ text: 'AFTER_BLOCK_PRESENT' }],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );

    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'text_budget_exceeded' }),
      ]),
    );
    expect(JSON.stringify(document.blocks)).toContain(
      '[content omitted: export text budget exceeded]',
    );
    expect(JSON.stringify(document.blocks)).toContain('AFTER_BLOCK_PRESENT');

    const records = Array.from({ length: 100 }, (_, index) => {
      const assistant = index % 2 === 1;
      return record(`budget-${index}`, index ? `budget-${index - 1}` : null, {
        type: assistant ? 'assistant' : 'user',
        message: {
          role: assistant ? 'model' : 'user',
          parts: [{ text: 'x'.repeat(100_000) }],
        },
      });
    });
    const globallyBounded = createExportTranscriptDocumentV1(
      records,
      sessionData,
      EXPORT_OPTIONS,
    );

    expect(globallyBounded.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(
      new TextEncoder().encode(
        globallyBounded.blocks
          .map((block) => ('text' in block ? block.text : ''))
          .join(''),
      ).byteLength,
    ).toBeLessThanOrEqual(EXPORT_TRANSCRIPT_LIMITS_V1.maxVisibleTextBytes);
  });

  // 【補足】引用記号 '> ' を 6000 段重ねた病的な Markdown は、パーサーの再帰が深くなりすぎて
  // RangeError（スタックオーバーフロー）を起こしうる。例外を漏らさず、テキストを
  // '[markdown omitted: complexity limit exceeded]' に置換して縮退すること。
  it('degrades pathological markdown without throwing a raw range error', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('deep-markdown', null, {
          message: {
            role: 'user',
            parts: [
              {
                text: `${'> '.repeat(6_000)}[link](https://example.com)`,
              },
            ],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );

    expect(document.blocks[0]).toMatchObject({
      kind: 'user',
      text: '[markdown omitted: complexity limit exceeded]',
    });
    expect(document.diagnostics).toContainEqual({
      code: 'markdown_complexity_exceeded',
      severity: 'warning',
      count: 1,
    });
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
  });

  // 【補足】逆に、コードブロック内の '*' 連続のような区切り文字は Markdown として解釈されないので、
  // 複雑度の上限に数えず原文どおり残す（引用 '>' の中や二重引用の中のコードブロックでも同様）。
  it.each([
    ['unquoted', (body: string) => ['```text', body, '```'].join('\n')],
    [
      'blockquoted',
      (body: string) => ['> ```text', `> ${body}`, '> ```'].join('\n'),
    ],
    [
      'nested blockquoted',
      (body: string) => ['>  > ```text', `>  > ${body}`, '>  > ```'].join('\n'),
    ],
  ])('preserves delimiter-heavy code in %s fences', (_name, createContent) => {
    const content = createContent('a*'.repeat(3_000));
    const document = createExportTranscriptDocumentV1(
      [
        record('delimiter-heavy-code', null, {
          message: { role: 'user', parts: [{ text: content }] },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );

    expect(document.blocks[0]).toMatchObject({
      kind: 'user',
      text: content,
    });
    expect(document.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: 'markdown_complexity_exceeded' }),
    );
  });

  // 【補足】mermaid ブロックと大量の '[' を含むテキストで複雑度上限を超えた場合も、置換して不完全扱いにする。
  it('marks rich-task complexity fallback as incomplete', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('rich-task-complexity', null, {
          message: {
            role: 'user',
            parts: [
              {
                text: ['```mermaid', 'graph TD', '```', '['.repeat(513)].join(
                  '\n',
                ),
              },
            ],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );

    expect(document.blocks[0]).toMatchObject({
      kind: 'user',
      text: '[markdown omitted: complexity limit exceeded]',
    });
    expect(document.diagnostics).toContainEqual({
      code: 'markdown_complexity_exceeded',
      severity: 'warning',
      count: 1,
    });
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
  });

  // 【補足】メタデータの repository URL からユーザー名・パスワード・クエリ・フラグメント（#…）を除去し、
  // 'url_sanitized' を記録する（git remote の URL にトークンが埋め込まれているケースを想定）。
  it('marks sanitized metadata URLs as incomplete without leaking secrets', () => {
    const document = createExportTranscriptDocumentV1(
      [record('user-url', null)],
      {
        ...sessionData,
        metadata: {
          ...sessionData.metadata,
          gitRepo:
            'https://alice:password@example.com/qwen-code?token=secret#fragment',
        },
      },
      EXPORT_OPTIONS,
    );
    const serialized = JSON.stringify(document);

    expect(document.metadata).toMatchObject({
      repository: 'https://example.com/qwen-code',
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toContainEqual({
      code: 'url_sanitized',
      severity: 'warning',
      count: 1,
    });
    expect(serialized).not.toContain('alice');
    expect(serialized).not.toContain('password');
    expect(serialized).not.toContain('secret');
  });

  // 【補足】配列の要素数上限（maxArrayLength = 1000）を超えた質問リストは 1000 件に切り詰め、
  // 'array_budget_exceeded' を記録する（ブラウザ側のレンダラーに巨大配列を渡さない）。
  it('marks array truncation before rendering', () => {
    const questions = Array.from(
      { length: EXPORT_TRANSCRIPT_LIMITS_V1.maxArrayLength + 1 },
      (_, index) => ({ question: `Question ${index}`, options: [] }),
    );
    const document = createExportTranscriptDocumentV1(
      [
        record('question-tool', null, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'question-1',
                  name: 'ask_user_question',
                  args: { questions },
                },
              },
            ],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const tool = document.blocks.find((block) => block.kind === 'tool');

    expect(tool?.preview.kind).toBe('ask_user_question');
    expect(
      tool?.preview.kind === 'ask_user_question'
        ? tool.preview.questions.length
        : 0,
    ).toBe(EXPORT_TRANSCRIPT_LIMITS_V1.maxArrayLength);
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toContainEqual({
      code: 'array_budget_exceeded',
      severity: 'warning',
      count: 1,
    });
  });

  // 【補足】Markdown 内の「クリックできるリンク」だけを無害化し、コード例は変えないことの網羅テスト。
  // - 通常リンク・自動リンク（<...>）・裸の URL・www. 始まり: 認証情報とクエリを除去（url_sanitized）
  // - javascript: リンク・参照定義（[evil]: javascript:...）: 除去（url_rejected）
  // - インラインコード（`...`）やコードフェンス内の URL: コードなので原文どおり残す
  // - ただし、インデント 4 つのコード扱いの行（git clone ...）は認証情報を消している点に注意
  //   （期待値は 'https://example.com/repo.git' を含み、'frank:password' を含まない）
  // CHAT_TRANSCRIPT_URL_CANARY はこのテスト専用の漏洩検知用の目印。
  it('sanitizes active Markdown links without changing code examples', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('markdown-links', null, {
          message: {
            role: 'user',
            parts: [
              {
                text: [
                  '[safe](https://example.com/path)',
                  '[credential](https://alice:password@example.com/private?CHAT_TRANSCRIPT_URL_CANARY#fragment)',
                  '[unsafe](javascript:CHAT_TRANSCRIPT_URL_CANARY)',
                  '[space]( javascript:CHAT_TRANSCRIPT_URL_CANARY )',
                  '<javascript:CHAT_TRANSCRIPT_URL_CANARY>',
                  '<https://bob:password@example.com/autolink?CHAT_TRANSCRIPT_URL_CANARY>',
                  'https://carol:password@example.com/bare?CHAT_TRANSCRIPT_URL_CANARY#fragment',
                  'www.example.com/path?CHAT_TRANSCRIPT_URL_CANARY',
                  '`[unequal](javascript:CHAT_TRANSCRIPT_URL_CANARY)``',
                  '> [evil]: javascript:CHAT_TRANSCRIPT_URL_CANARY',
                  '> [reference][evil]',
                  '```js `not-a-fence`',
                  '[after-invalid-fence](javascript:CHAT_TRANSCRIPT_URL_CANARY)',
                  '`https://dave:password@example.com/inline?CHAT_TRANSCRIPT_URL_CANARY`',
                  'You can clone with:',
                  '    git clone https://frank:password@example.com/repo.git?CHAT_TRANSCRIPT_URL_CANARY',
                  '> ```bash',
                  '> curl https://grace:password@example.com/api?CHAT_TRANSCRIPT_URL_CANARY',
                  '> ```',
                  '```text',
                  'https://erin:password@example.com/fenced?CHAT_TRANSCRIPT_URL_CANARY',
                  '```',
                ].join('\n'),
              },
            ],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const text =
      document.blocks[0]?.kind === 'user' ? document.blocks[0].text : '';

    expect(text).toContain('[safe](https://example.com/path)');
    expect(text).toContain('[credential](<https://example.com/private>)');
    expect(text).toContain('\nhttps://example.com/autolink\n');
    expect(text).toContain('https://example.com/bare');
    expect(text).toContain('http://www.example.com/path');
    expect(text).not.toContain(
      'https://example.com/autolink?CHAT_TRANSCRIPT_URL_CANARY',
    );
    expect(text).not.toContain(
      'https://example.com/bare?CHAT_TRANSCRIPT_URL_CANARY',
    );
    expect(text).not.toContain(
      'http://www.example.com/path?CHAT_TRANSCRIPT_URL_CANARY',
    );
    expect(text).toContain(
      '`https://dave:password@example.com/inline?CHAT_TRANSCRIPT_URL_CANARY`',
    );
    expect(text).toContain('https://example.com/repo.git');
    expect(text).toContain(
      '> curl https://grace:password@example.com/api?CHAT_TRANSCRIPT_URL_CANARY',
    );
    expect(text).toContain(
      'https://erin:password@example.com/fenced?CHAT_TRANSCRIPT_URL_CANARY',
    );
    expect(text).not.toContain('javascript:');
    expect(text).not.toContain('frank:password');
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toEqual(
      expect.arrayContaining([
        { code: 'url_rejected', severity: 'warning', count: 6 },
        { code: 'url_sanitized', severity: 'warning', count: 5 },
      ]),
    );
  });

  // 【補足】exec_code ツールの code 引数のような「構造化されたコード項目」は Markdown ではないので、
  // 中の URL や画像記法 '![...](...)' に Markdown 用の無害化をかけず、そのまま code_block プレビューにする。
  it('preserves Markdown-like syntax inside structured code fields', () => {
    const code = [
      "const endpoint = 'https://example.com/api?mode=test#fragment';",
      "const literal = '![not-an-image](https://example.com/image.png)';",
    ].join('\n');
    const document = createExportTranscriptDocumentV1(
      [
        record('code-tool', null, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'code-1',
                  name: 'exec_code',
                  args: { language: 'typescript', code },
                },
              },
            ],
          },
        }),
        record('code-result', 'code-tool', {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'code-1',
                  name: 'exec_code',
                  response: { output: 'ok' },
                },
              },
            ],
          },
          toolCallResult: {
            callId: 'code-1',
            resultDisplay: {
              type: 'vision_bridge_notice',
              summary: 'Execution complete',
              notice: 'No output.',
            },
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const tool = document.blocks.find((block) => block.kind === 'tool');

    expect(tool?.preview).toEqual({
      kind: 'code_block',
      language: 'typescript',
      code,
    });
    expect(document.metadata).toMatchObject({
      complete: true,
      truncated: false,
    });
  });

  // 【補足】101 個目以降の mermaid ブロックは '```text [source fallback: mermaid]' に格下げされ、
  // 図としては描画されないがソースは読める。内容は失われないので complete=true のまま、警告だけ記録する。
  it('freezes rich rendering after 100 tasks while preserving safe source', () => {
    const content = Array.from(
      { length: EXPORT_TRANSCRIPT_LIMITS_V1.maxRichRenderTasks + 1 },
      (_, index) => `\`\`\`mermaid\ngraph TD; A${index}-->B${index}\n\`\`\``,
    ).join('\n');
    const document = createExportTranscriptDocumentV1(
      [
        record('rich-user', null, {
          message: { role: 'user', parts: [{ text: content }] },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );

    const block = document.blocks[0];
    expect(block?.kind).toBe('user');
    expect(block && 'text' in block ? block.text : '').toContain(
      '```text [source fallback: mermaid]',
    );
    expect(document.metadata).toMatchObject({
      complete: true,
      truncated: false,
    });
    expect(document.diagnostics).toContainEqual({
      code: 'rich_render_budget_exceeded',
      severity: 'warning',
      count: 1,
    });
  });

  // 【補足】改行コードが CRLF（Windows）や CR 単独でも、コードフェンスを正しく数えて格下げできること
  // （LF 前提の処理だと数え漏れや例外につながる）。
  it.each([
    ['CRLF', '\r\n'],
    ['bare CR', '\r'],
  ])(
    'freezes rich rendering without aborting for %s fences',
    (_name, lineEnding) => {
      const content = Array.from(
        { length: EXPORT_TRANSCRIPT_LIMITS_V1.maxRichRenderTasks + 1 },
        (_, index) =>
          ['```js', `console.log(${index});`, '```'].join(lineEnding),
      ).join(lineEnding);
      const document = createExportTranscriptDocumentV1(
        [
          record('rich-line-endings', null, {
            message: { role: 'user', parts: [{ text: content }] },
          }),
        ],
        sessionData,
        EXPORT_OPTIONS,
      );
      const text =
        document.blocks[0]?.kind === 'user' ? document.blocks[0].text : '';

      expect(text).toContain('```text [source fallback: js]');
      expect(document.diagnostics).toContainEqual({
        code: 'rich_render_budget_exceeded',
        severity: 'warning',
        count: 1,
      });
    },
  );

  // 【補足】ブラウザ側レンダラーがコードブロックとして認識する変種（バッククォート 4 つ、~~~ フェンス、
  // 引用 '>' 内のフェンス、言語名の前がタブ）もリッチ描画タスクとして数えること。数え漏れがあると
  // 上限をすり抜けてレンダラーに過大な負荷をかけられる。
  it('counts renderer-compatible fence variants and container fences', () => {
    const fence = (index: number): string => {
      switch (index % 4) {
        case 0:
          return `\`\`\`\`mermaid\ngraph TD; A${index}-->B${index}\n\`\`\`\``;
        case 1:
          return `~~~~ mermaid\ngraph TD; A${index}-->B${index}\n~~~~`;
        case 2:
          return `> \`\`\`mermaid\n> graph TD; A${index}-->B${index}\n> \`\`\``;
        default:
          return `\`\`\`\tmermaid\ngraph TD; A${index}-->B${index}\n\`\`\``;
      }
    };
    const content = Array.from(
      { length: EXPORT_TRANSCRIPT_LIMITS_V1.maxRichRenderTasks + 1 },
      (_, index) => fence(index),
    ).join('\n');
    const document = createExportTranscriptDocumentV1(
      [
        record('rich-variants', null, {
          message: { role: 'user', parts: [{ text: content }] },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );

    expect(document.diagnostics).toContainEqual({
      code: 'rich_render_budget_exceeded',
      severity: 'warning',
      count: 1,
    });
  });

  // 【補足】画像生成ツールのサムネイル（data: URI、約 600KB）はテキスト予算（1 項目 400KB）ではなく
  // 画像予算で数えるので、置換されずに残る。MIME タイプの大文字 'IMAGE/PNG' は小文字に正規化される。
  // また base64 内の '/Users/alice' という並びをホームパスとして扱わない。
  it('budgets image-generation thumbnails as raster data, not visible text', () => {
    const thumbnailData = `iVBORw0KGgoA/Users/alice${'A'.repeat(600 * 1024 - 24)}`;
    const thumbnailUrl = `data:IMAGE/PNG;base64,${thumbnailData}`;
    const document = createExportTranscriptDocumentV1(
      [
        record('image-tool', null, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'image-1',
                  name: 'dalle3_generate',
                  args: { prompt: 'A safe image', thumbnailUrl },
                },
              },
            ],
          },
        }),
        record('image-result', 'image-tool', {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'image-1',
                  name: 'dalle3_generate',
                  response: { output: 'Generated image' },
                },
              },
            ],
          },
          toolCallResult: {
            callId: 'image-1',
            resultDisplay: 'Generated image',
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const tool = document.blocks.find((block) => block.kind === 'tool');

    expect(tool?.preview).toMatchObject({
      kind: 'image_generation',
      thumbnailUrl: `data:image/png;base64,${thumbnailData}`,
    });
    expect(JSON.stringify(document)).not.toContain('data:IMAGE/PNG');
    expect(document.metadata).toMatchObject({
      complete: true,
      truncated: false,
    });
    expect(document.diagnostics).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'text_budget_exceeded' }),
      ]),
    );
  });

  // 【補足】ここからは生成関数を通さず、手作りの文書を assertExportTranscriptDocumentV1 に直接渡す
  // 検証関数側のテスト（生成側にバグがあっても最後の検証で止める、多層防御の確認）。
  // 可視テキスト中のホームパス（平文・URL 隣接・file://localhost）は 'home_path_forbidden' で拒否し、
  // 画像データ（images[].data）は中身をテキストとして検査しないので通す。
  it('rejects home paths in validated visible text without inspecting raster data', () => {
    const envelope = {
      schemaVersion: 1,
      rendererVersion: '0.21.11-test.1',
      diagnostics: [],
      metadata: {
        exportedAt: '2026-08-16T01:00:00.000Z',
        complete: true,
        truncated: false,
      },
    };

    expect(() =>
      assertExportTranscriptDocumentV1({
        ...envelope,
        blocks: [
          {
            id: 'user-home-path',
            kind: 'user',
            clientReceivedAt: 0,
            createdAt: 0,
            updatedAt: 0,
            text: 'Leaked /Users/alice/private.txt',
            streaming: false,
          },
        ],
      }),
    ).toThrowError('home_path_forbidden');

    expect(() =>
      assertExportTranscriptDocumentV1({
        ...envelope,
        blocks: [
          {
            id: 'user-url-home-path',
            kind: 'user',
            clientReceivedAt: 0,
            createdAt: 0,
            updatedAt: 0,
            text: 'Leaked https://example.com/a,/home/alice/private.txt',
            streaming: false,
          },
        ],
      }),
    ).toThrowError('home_path_forbidden');

    expect(() =>
      assertExportTranscriptDocumentV1({
        ...envelope,
        blocks: [
          {
            id: 'user-file-home-path',
            kind: 'user',
            clientReceivedAt: 0,
            createdAt: 0,
            updatedAt: 0,
            text: 'Leaked file://localhost/HOME/alice/private.txt',
            streaming: false,
          },
        ],
      }),
    ).toThrowError('home_path_forbidden');

    expect(() =>
      assertExportTranscriptDocumentV1({
        ...envelope,
        blocks: [
          {
            id: 'user-raster-data',
            kind: 'user',
            clientReceivedAt: 0,
            createdAt: 0,
            updatedAt: 0,
            text: 'Safe image',
            streaming: false,
            images: [{ data: 'iVBORw0KGgoA/home/AA', mimeType: 'image/png' }],
          },
        ],
      }),
    ).not.toThrow();
  });

  // 【補足】検証関数のエラー種別を表形式（cases 配列）でまとめて確認する。envelope() / block() / tool() は
  // 最小限の正しい文書・ブロックを作るヘルパーで、各ケースはそこに 1 か所だけ違反を入れる。
  // - schema_validation_failed: JSON Schema 違反（不正なバージョン文字列、未知のプロパティ、未知の列挙値など）
  // - duplicate_block_id: ブロック ID の重複
  // - invalid_markdown_image / invalid_markdown_url: 外部画像や認証情報付きリンク
  // - invalid_metadata / invalid_metadata_state: 危険な repository URL や、警告があるのに truncated=false など
  //   診断情報とメタデータの状態が矛盾しているもの
  it('rejects schema and semantic safety violations', () => {
    const envelope = (
      blocks: unknown[] = [],
      overrides: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      schemaVersion: 1,
      rendererVersion: '0.21.11-test.1',
      blocks,
      diagnostics: [],
      metadata: {
        exportedAt: '2026-08-16T01:00:00.000Z',
        complete: true,
        truncated: false,
      },
      ...overrides,
    });
    const block = (
      id: string,
      kind: string,
      fields: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      id,
      kind,
      clientReceivedAt: 0,
      createdAt: 0,
      updatedAt: 0,
      ...fields,
    });
    const tool = (fields: Record<string, unknown>): Record<string, unknown> =>
      block('tool-safe', 'tool', {
        toolCallId: 'read-1',
        title: 'Read',
        status: 'completed',
        preview: { kind: 'file_read', path: 'index.ts' },
        ...fields,
      });
    const cases: Array<{ value: unknown; error: string }> = [
      {
        value: envelope([], { rendererVersion: 'latest' }),
        error: 'schema_validation_failed',
      },
      {
        value: { ...envelope(), widened: true },
        error: 'schema_validation_failed',
      },
      {
        value: envelope([
          block('duplicate', 'prompt_cancelled'),
          block('duplicate', 'prompt_cancelled'),
        ]),
        error: 'duplicate_block_id',
      },
      {
        value: envelope([
          block('permission-safe', 'permission', {
            requestId: 'permission-1',
            title: 'Allow read?',
            options: [
              { optionId: 'permission-option-1', label: 'Allow', raw: null },
            ],
            preview: { kind: 'generic' },
            resolved: 'selected:' + CANARY,
          }),
        ]),
        error: 'schema_validation_failed',
      },
      {
        value: envelope([tool({ status: 'failed', title: 'Read failed' })]),
        error: 'schema_validation_failed',
      },
      {
        value: envelope([
          tool({ resultPreview: { kind: 'generic', summary: '   ' } }),
        ]),
        error: 'schema_validation_failed',
      },
      {
        value: envelope([
          tool({
            preview: {
              kind: 'file_read',
              path: 'index.ts',
              credential: CANARY,
            },
          }),
        ]),
        error: 'schema_validation_failed',
      },
      {
        value: envelope([
          block('error-safe', 'error', {
            text: 'Failed safely',
            errorKind: 'unknown-' + CANARY,
          }),
        ]),
        error: 'schema_validation_failed',
      },
      {
        value: envelope([
          tool({
            toolCallId: 'image-1',
            title: 'Generate image',
            status: 'cancelled',
            preview: {
              kind: 'image_generation',
              prompt: 'A safe image',
              thumbnailUrl: 'data:IMAGE/PNG;base64,iVBORw0KGgo=',
            },
          }),
        ]),
        error: 'schema_validation_failed',
      },
      {
        value: envelope([
          block('user-safe', 'user', {
            text: 'Hello',
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        ]),
        error: 'schema_validation_failed',
      },
      {
        value: envelope([
          block('user-safe', 'user', {
            text: '![remote](https://example.invalid/track.png)',
            streaming: false,
          }),
        ]),
        error: 'invalid_markdown_image',
      },
      {
        value: envelope([
          block('user-safe', 'user', {
            text: '[![remote](https://example.invalid/nested-track.png)](https://example.com)',
            streaming: false,
          }),
        ]),
        error: 'invalid_markdown_image',
      },
      {
        value: envelope([
          block('user-safe', 'user', {
            text: '[credential](https://alice:password@example.com/path?token=canary)',
            streaming: false,
          }),
        ]),
        error: 'invalid_markdown_url',
      },
      {
        value: envelope([], {
          metadata: {
            exportedAt: '2026-08-16T01:00:00.000Z',
            complete: true,
            truncated: false,
            repository: 'https://secret@example.com/qwen-code?token=canary',
          },
        }),
        error: 'invalid_metadata',
      },
      {
        value: envelope([], {
          diagnostics: [
            { code: 'url_sanitized', severity: 'warning', count: 1 },
          ],
          metadata: {
            exportedAt: '2026-08-16T01:00:00.000Z',
            complete: false,
            truncated: false,
          },
        }),
        error: 'invalid_metadata_state',
      },
      {
        value: envelope([], {
          diagnostics: [
            {
              code: 'encoded_content_omitted',
              severity: 'warning',
              count: 1,
            },
          ],
          metadata: {
            exportedAt: '2026-08-16T01:00:00.000Z',
            complete: false,
            truncated: false,
          },
        }),
        error: 'invalid_metadata_state',
      },
    ];

    for (const testCase of cases) {
      expect(() =>
        assertExportTranscriptDocumentV1(testCase.value),
      ).toThrowError(testCase.error);
    }
  });

  // 【補足】自分自身を参照する循環オブジェクトを再帰的に検証すると無限ループ/スタックオーバーフローになる。
  // 再帰的な検証の前に循環を検出し、'cyclic_envelope' エラーにすること。
  it('rejects cyclic envelopes before recursive field validation', () => {
    const document = createExportTranscriptDocumentV1([], sessionData, {
      rendererVersion: '0.21.11-test.1',
      exportedAt: '2026-08-16T01:00:00.000Z',
    });
    const cyclic = structuredClone(document) as unknown as Record<
      string,
      unknown
    >;
    cyclic['metadata'] = cyclic;

    expect(() => assertExportTranscriptDocumentV1(cyclic)).toThrowError(
      expect.objectContaining({ code: 'cyclic_envelope' }),
    );
  });

  // 【補足】「URL に認証情報やクエリを含めない」という制約は JSON Schema では表現しにくいため、
  // 意味的検証で web_fetch プレビューの URL を拒否する（'invalid_block'）。
  it('rejects unsafe structured URLs that JSON Schema cannot express', () => {
    expect(() =>
      assertExportTranscriptDocumentV1({
        schemaVersion: 1,
        rendererVersion: '0.21.11-test.1',
        blocks: [
          {
            id: 'unsafe-fetch',
            kind: 'tool',
            clientReceivedAt: 0,
            createdAt: 0,
            updatedAt: 0,
            toolCallId: 'fetch-1',
            title: 'Fetch',
            status: 'cancelled',
            preview: {
              kind: 'web_fetch',
              url: 'https://alice:password@example.com/path?token=secret',
            },
          },
        ],
        diagnostics: [],
        metadata: {
          exportedAt: '2026-08-16T01:00:00.000Z',
          complete: true,
          truncated: false,
        },
      }),
    ).toThrowError('invalid_block');
  });

  // 【補足】診断情報の code に改行などを含む不正なラベルは 'invalid_diagnostic' で拒否する。
  it('preserves semantic validation for diagnostic labels', () => {
    const document = createExportTranscriptDocumentV1([], sessionData, {
      rendererVersion: '0.21.11-test.1',
      exportedAt: '2026-08-16T01:00:00.000Z',
    });

    expect(() =>
      assertExportTranscriptDocumentV1({
        ...document,
        diagnostics: [{ code: 'unsafe\nlabel', severity: 'info', count: 1 }],
      }),
    ).toThrowError('invalid_diagnostic');
  });

  // 【補足】プロパティ数が上限（1000）を超えるオブジェクトは、各フィールドを検証する前に
  // 'object_property_budget_exceeded' で拒否する（巨大オブジェクトで検証処理を重くさせない）。
  it('rejects object property floods before field validation', () => {
    const document = createExportTranscriptDocumentV1([], sessionData, {
      rendererVersion: '0.21.11-test.1',
      exportedAt: '2026-08-16T01:00:00.000Z',
    });
    const metadata = Object.fromEntries(
      Array.from(
        { length: EXPORT_TRANSCRIPT_LIMITS_V1.maxObjectProperties + 1 },
        (_, index) => [`extra-${index}`, index],
      ),
    );

    expect(() =>
      assertExportTranscriptDocumentV1({ ...document, metadata }),
    ).toThrowError(
      expect.objectContaining({ code: 'object_property_budget_exceeded' }),
    );
  });

  // 【補足】Markdown 中の画像にも添付画像と同じ方針を適用する:
  // - 外部 URL の画像（閲覧時に第三者サーバーへアクセスが飛ぶトラッキングになる）、SVG（スクリプトを含みうる）、
  //   アニメーション GIF、参照形式の画像、<img> タグは除去（ここでは 7 件、markdown_image_rejected）
  // - 署名の正しい PNG の data: 画像は残す
  // - コード内（インライン・フェンス・インデント）やエスケープされた '\![...]' は画像ではないので残す。
  //   バックスラッシュが偶数個（'\\\\!'）だとエスケープが打ち消され画像として扱われ、奇数個なら残る。
  it('applies the structured raster policy to Markdown images', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('markdown-images', null, {
          message: {
            role: 'user',
            parts: [
              {
                text: [
                  '![remote](https://example.invalid/track.png)',
                  '[![nested remote](https://example.invalid/nested-track.png?u=victim)](https://example.com)',
                  '![svg](data:image/svg+xml;base64,PHN2Zy8+)',
                  '![safe](data:image/png;base64,iVBORw0KGgo=)',
                  '[![nested safe](data:image/png;base64,iVBORw0KGgo=)](https://example.com)',
                  '',
                  '![animated reference][animated-gif]',
                  '',
                  '[animated-gif]: data:image/gif;base64,LAAs',
                  '',
                  '![remote reference][tracker]',
                  '',
                  '[tracker]: https://example.invalid/reference.png',
                  '',
                  '<img src="https://example.invalid/html.png">',
                  '',
                  '`![inline code](https://example.invalid/inline-code.png)`',
                  '```md',
                  '![fenced code](https://example.invalid/fenced-code.png)',
                  '```',
                  '    ![indented code](https://example.invalid/indented-code.png)',
                  '\\![escaped image](https://example.invalid/escaped-image.png)',
                  '\\\\![even escape](https://example.invalid/even-escape.png)',
                  '\\\\\\![odd escape](https://example.invalid/odd-escape.png)',
                ].join('\n'),
              },
            ],
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const text =
      document.blocks[0]?.kind === 'user' ? document.blocks[0].text : '';

    expect(text).not.toContain('track.png');
    expect(text).not.toContain('nested-track.png');
    expect(text).not.toContain('<img');
    expect(text).toContain('inline-code.png');
    expect(text).toContain('fenced-code.png');
    expect(text).toContain('indented-code.png');
    expect(text).toContain('escaped-image.png');
    expect(text).not.toContain('even-escape.png');
    expect(text).toContain('odd-escape.png');
    expect(text).not.toContain('image/svg+xml');
    expect(text).toContain('data:image/png;base64,iVBORw0KGgo=');
    expect(text).toContain(
      '[![nested safe](data:image/png;base64,iVBORw0KGgo=)](https://example.com)',
    );
    expect(text).not.toContain('![animated reference](');
    expect(document.metadata).toMatchObject({
      complete: false,
      truncated: true,
    });
    expect(document.diagnostics).toContainEqual({
      code: 'markdown_image_rejected',
      severity: 'warning',
      count: 7,
    });
  });

  // 【補足】アニメーション判定の誤検出防止。静止 GIF の圧縮データ中に、たまたまフレーム区切りと同じバイト列が
  // 現れても、アニメーション GIF と誤判定して拒否しないこと（GIF の構造を正しく辿って判定している）。
  it('accepts a static GIF whose compressed payload contains descriptor bytes', () => {
    const staticGif =
      'R0lGODlhCAAIAPUAAAAAABUAAAAcABoLGwAgAAAxAAA+AB0oGQMbN2UcGEM1AGsnJwBFCQBzBRhNIh9XOmFBNxAATBg5XTUTZGcTT1IsTT56RlVlQk1teGhrZ4I8XVqhUX2Vczl0hklUgmGRkm2Co22uwIiBg5KSkpmljZWEoq2IuYWzqYi/rJm7oJ+1uJ67vbi5u7i8u8Cxl8WSqciitLP2utzFs7WU2NCgwtOZ7vas/73Ow7T32Lf938bRxNHgz8vf69js7gAAAAAAACH5BAAAAAAALAAAAAAIAAgAAAY6wJ0u1+PJaDaW6oaLsWa1UOm0QrleMNEHNDKlSCOIxoPZcDIdSmIxuVgekooiEGE0HIjBoQAgGAQAQQA7';

    expect(() =>
      assertExportTranscriptDocumentV1({
        schemaVersion: 1,
        rendererVersion: '0.21.11-test.1',
        blocks: [
          {
            id: 'user-safe',
            kind: 'user',
            clientReceivedAt: 0,
            createdAt: 0,
            updatedAt: 0,
            text: 'Static GIF',
            streaming: false,
            images: [{ data: staticGif, mimeType: 'image/gif' }],
          },
        ],
        diagnostics: [],
        metadata: {
          exportedAt: '2026-08-16T01:00:00.000Z',
          complete: true,
          truncated: false,
        },
      }),
    ).not.toThrow();
  });

  // 【補足】V1 スキーマの上限値はブラウザ側レンダラー（web-templates）と一致している必要があるので、
  // 値を固定して意図しない変更を検知する。
  it('freezes every V1 limit in one shared constant', () => {
    expect(EXPORT_TRANSCRIPT_LIMITS_V1).toEqual({
      maxBlocks: 1_000,
      maxTextBytes: 400 * 1024,
      maxVisibleTextBytes: 8 * 1024 * 1024,
      maxRasterBytes: 8 * 1024 * 1024,
      maxTotalRasterBytes: 16 * 1024 * 1024,
      maxEnvelopeBytes: 32 * 1024 * 1024,
      maxObjectDepth: 16,
      maxObjectProperties: 1_000,
      maxArrayLength: 1_000,
      maxRichRenderTasks: 100,
    });
  });

  // 【補足】外部エージェントの返信（agent_message）とメンション投稿（agent_mention）の両方で、
  // ブロックに author: { name } を付けてどのエージェントの発言か分かるようにする。
  it("names the agent on an agent's reply and on its posts", () => {
    const records = [
      record('prompt', null),
      record('answer', 'prompt', {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'Main answer.' }] },
      }),
      record('agent-reply', 'answer', {
        subtype: 'agent_message',
        provenance: 'external_agent',
        message: {
          role: 'user',
          parts: [{ text: '<agent_message>Looks good.</agent_message>' }],
        },
        systemPayload: {
          displayText: 'Looks good.',
          author: { agentId: 'agent-1', name: 'claude-B', color: '#f80' },
          runId: 'run-1',
          status: 'completed',
        },
        agentId: 'agent-1',
        agentName: 'claude-B',
      }),
      record('agent-post', 'agent-reply', {
        subtype: 'agent_mention',
        provenance: 'external_agent',
        systemPayload: {
          displayText: '@codex-C your turn',
          mentionedAgentIds: ['agent-2'],
          author: { agentId: 'agent-1', name: 'claude-B' },
        },
      }),
    ];
    const document = createExportTranscriptDocumentV1(
      records,
      sessionData,
      EXPORT_OPTIONS,
    );
    expect(
      document.blocks.map((block) => [
        block.kind,
        'text' in block ? block.text : undefined,
        'author' in block ? block.author : undefined,
      ]),
    ).toEqual([
      ['user', 'prompt', undefined],
      ['assistant', 'Main answer.', undefined],
      ['assistant', 'Looks good.', { name: 'claude-B' }],
      ['user', '@codex-C your turn', { name: 'claude-B' }],
    ]);
    // Only the name travels: no agent id, color or raw meta.
    // （訳）引き継がれるのは名前だけ: エージェント ID・表示色・生のメタ情報は出力しない。
    expect(JSON.stringify(document)).not.toContain('agent-1');
    expect(JSON.stringify(document)).not.toContain('qwenAgentMessage');
    expect(() => assertExportTranscriptDocumentV1(document)).not.toThrow();
  });

  // 【補足】author の検証: 制御文字（\u0007 = ベル）を含む名前は 'invalid_block'、
  // name 以外のプロパティ（agentId）の追加や空の名前はスキーマ違反として拒否する。
  // withAuthor() は生成済み文書の author だけを差し替えた複製を作るヘルパー。
  it('rejects an unsafe or widened block author', () => {
    const document = createExportTranscriptDocumentV1(
      [
        record('agent-reply', null, {
          subtype: 'agent_message',
          systemPayload: {
            displayText: 'Hi.',
            author: { agentId: 'agent-1', name: 'claude-B' },
            runId: 'run-1',
            status: 'completed',
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const withAuthor = (author: unknown) => ({
      ...document,
      blocks: document.blocks.map((block) =>
        'author' in block ? { ...block, author } : block,
      ),
    });
    expect(() =>
      assertExportTranscriptDocumentV1(withAuthor({ name: 'bad\u0007name' })),
    ).toThrowError('invalid_block');
    expect(() =>
      assertExportTranscriptDocumentV1(
        withAuthor({ name: 'claude-B', agentId: 'agent-1' }),
      ),
    ).toThrowError('schema_validation_failed');
    expect(() =>
      assertExportTranscriptDocumentV1(withAuthor({ name: '' })),
    ).toThrowError('schema_validation_failed');
  });

  // 【補足】escapeJsonForHtmlScriptData()（html-script-data.ts）は、JSON を HTML の <script> 内に埋め込む際に
  // '</script>'（大文字小文字問わず）や '<!--' でスクリプトが途中終了・解釈変更されるのを防ぎ、
  // JS では改行扱いになる U+2028/U+2029 も \u エスケープする。これが無いと文書中の文字列で HTML 注入ができてしまう。
  it('escapes HTML script terminators in serialized document data', () => {
    const escaped = escapeJsonForHtmlScriptData(
      JSON.stringify({ text: '</ScRiPt><!--\u2028\u2029' }),
    );

    expect(escaped.toLowerCase()).not.toContain('</script');
    expect(escaped).not.toContain('<!--');
    expect(escaped).toContain('\\u2028');
    expect(escaped).toContain('\\u2029');
  });

  // 【補足】生成オプションの検証: レンダラーバージョンは数値のバージョン形式（'latest' は不可）、
  // エクスポート時刻は日付として解釈できる文字列でなければ、生成時点で例外にする。
  it('rejects invalid producer versions and export timestamps', () => {
    expect(() =>
      createExportTranscriptDocumentV1([], sessionData, {
        ...EXPORT_OPTIONS,
        rendererVersion: 'latest',
      }),
    ).toThrowError('invalid_renderer_version');
    expect(() =>
      createExportTranscriptDocumentV1([], sessionData, {
        ...EXPORT_OPTIONS,
        exportedAt: 'not-a-date',
      }),
    ).toThrowError('invalid_exported_at');
  });
});
