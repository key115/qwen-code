/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_FAST_RECALL_DOCS,
  RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT_ENV,
  resolveRelevantAutoMemoryPromptForQuery,
  selectRelevantAutoMemoryDocuments,
} from './recall.js';
import type { Config } from '../config/config.js';
import { selectRelevantAutoMemoryDocumentsByModel } from './relevanceSelector.js';
import {
  parseAutoMemoryTopicDocument,
  rereadAutoMemoryDocument,
  scanAllAutoMemoryTopicDocuments,
  scanAllUserAutoMemoryTopicDocuments,
  scanAutoMemorySnapshot,
  type MemorySourceStatus,
  type ScannedAutoMemoryDocument,
} from './scan.js';
import { logMemoryRecall } from '../telemetry/index.js';
import { toAutoMemoryRef } from './tree.js';

// 【補足】このファイルの役割: recall.ts（自動メモリのリコール＝ユーザーの問い合わせに関連する
// 保存済みメモリを選び、プロンプトに挿入できる形に整形する処理）のユニットテスト。
// 対象は主に 2 つ:
//   - selectRelevantAutoMemoryDocuments: LLM を使わない決定的なスコアリング（語彙一致・多言語
//     トークン化・NFKC 正規化・同点時の並び順など）
//   - resolveRelevantAutoMemoryPromptForQuery: 走査 → fast 結果の公開（onFastResult）→
//     モデルセレクター → 再読込 → プロンプト整形 → テレメトリ記録、という全体の流れ
// 走査（scan.js）・モデルセレクター（relevanceSelector.js）・テレメトリはモックし、
// 戻り値や呼び出し引数を検査する。本番の呼び出し元は packages/core/src/memory/manager.ts。
// 関連テスト: recall-eval.test.ts（品質の数値評価）、recall-delivery-eval.test.ts（配信評価）。

// 【補足】vi.hoisted は、vi.mock のファクトリ（ファイル先頭へ巻き上げられて import より先に
// 実行される）から参照できるよう、変数の初期化も巻き上げる仕組み。これでデバッグロガーの
// warn 呼び出しをテストから検査できる。

const debugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => debugLogger,
}));

// 【補足】scan.js は部分モック: パース関数などは本物を使い、ファイルシステムを走査する関数だけ差し替える。
vi.mock('./scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./scan.js')>();
  return {
    ...actual,
    scanAutoMemorySnapshot: vi.fn(),
    scanAllAutoMemoryTopicDocuments: vi.fn(),
    // Explicit mock: the real implementation silently scans the user's
    // memory directory when it exists, so the empty pool must stay hermetic.
    // （明示的なモック: 本物の実装は、ユーザーのメモリディレクトリが存在すると黙ってそれを
    // 走査してしまうので、空のプールを外部環境から隔離（hermetic）しておく必要がある。）
    scanAllUserAutoMemoryTopicDocuments: vi.fn().mockResolvedValue([]),
    rereadAutoMemoryDocument: vi.fn(),
  };
});

// 【補足】LLM によるメモリ選択（サイドクエリ）は完全モック。テレメトリは logMemoryRecall だけ差し替える。
vi.mock('./relevanceSelector.js', () => ({
  selectRelevantAutoMemoryDocumentsByModel: vi.fn(),
}));

vi.mock('../telemetry/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../telemetry/index.js')>()),
  logMemoryRecall: vi.fn(),
}));

// 【補足】基本のテスト用文書 2 件（reference: レイテンシのダッシュボード / project: リリース凍結）。
const docs: ScannedAutoMemoryDocument[] = [
  {
    scope: 'project',
    type: 'reference',
    filePath: '/tmp/reference.md',
    relativePath: 'reference.md',
    filename: 'reference.md',
    title: 'Reference Memory',
    description: 'Dashboards and external docs',
    category: 'project_introduction',
    keywords: ['latency dashboard'],
    usageScenarios: ['checking latency dashboards'],
    body: 'Grafana dashboard: grafana.internal/d/api-latency',
    mtimeMs: 3,
  },
  {
    scope: 'project',
    type: 'project',
    filePath: '/tmp/project.md',
    relativePath: 'project.md',
    filename: 'project.md',
    title: 'Project Memory',
    description: 'Project constraints and release context',
    category: 'important_decision',
    keywords: [],
    usageScenarios: ['planning release work'],
    body: 'Release freeze starts Friday.',
    mtimeMs: 2,
  },
];

// 【補足】「最近使ったツール」除外のテスト用文書。ata-tool.md はツールのスキーマ・失敗記録（除外対象）、
// ata-gotcha.md（既知の回避策）と ata-owner.md（担当・エスカレーション）は残すべき運用情報。
const activeToolDocs: ScannedAutoMemoryDocument[] = [
  {
    scope: 'project',
    type: 'reference',
    filePath: '/tmp/ata-tool.md',
    relativePath: 'ata-tool.md',
    filename: 'ata-tool.md',
    title: 'ATA tool schema notes',
    description:
      'article-list-query parameter schema and failed tool-call attempts',
    category: 'tool_experience',
    keywords: [],
    usageScenarios: ['using ATA tool schema'],
    body: 'ata::article-list-query failed with guessed field mappings.',
    mtimeMs: 4,
  },
  {
    scope: 'project',
    type: 'reference',
    filePath: '/tmp/ata-gotcha.md',
    relativePath: 'ata-gotcha.md',
    filename: 'ata-gotcha.md',
    title: 'ATA tool gotcha',
    description: 'article-list-query known workaround for transient failures',
    category: 'common_pitfall',
    keywords: [],
    usageScenarios: ['handling ATA failures'],
    body: 'Retry after checking the ATA oncall note.',
    mtimeMs: 6,
  },
  {
    scope: 'project',
    type: 'reference',
    filePath: '/tmp/ata-owner.md',
    relativePath: 'ata-owner.md',
    filename: 'ata-owner.md',
    title: 'ATA escalation',
    description: 'ATA service owner and escalation path',
    category: 'tool_experience',
    keywords: [],
    usageScenarios: ['escalating ATA issues'],
    body: 'Ask the ATA oncall when the service returns systemError.',
    mtimeMs: 5,
  },
];

const completeSourceStatus: MemorySourceStatus = {
  requestedScopes: ['project', 'user'],
  searchedScopes: ['project', 'user'],
  unavailableScopes: [],
  complete: true,
  incompleteScopes: [],
};

// 【補足】構造化モードの走査（scanAutoMemorySnapshot）が指定の文書を全スコープ検索済みとして返すようにする。
function mockSnapshot(snapshotDocs: ScannedAutoMemoryDocument[]): void {
  vi.mocked(scanAutoMemorySnapshot).mockResolvedValue({
    docs: snapshotDocs,
    sourceStatus: completeSourceStatus,
  });
}

// 【補足】必要なフィールドだけ指定してテスト用文書を作るファクトリ。
// `ScannedAutoMemoryDocument['type']` はインデックスアクセス型（型のプロパティの型を取り出す）。
function memoryDoc(
  filename: string,
  type: ScannedAutoMemoryDocument['type'],
  title: string,
  description: string,
  body: string,
): ScannedAutoMemoryDocument {
  return {
    scope: 'project',
    type,
    filePath: `/tmp/${filename}`,
    relativePath: filename,
    filename,
    title,
    description,
    category: 'uncategorized',
    keywords: [],
    usageScenarios: [],
    body,
    mtimeMs: 1,
  };
}

// 【補足】多言語（中国語・日本語・韓国語・英語・混在・ひらがなのみ）の文書コーパス。
const multilingualDocs: ScannedAutoMemoryDocument[] = [
  memoryDoc(
    'zh-deploy.md',
    'project',
    '生产部署流程',
    '发布检查清单',
    '上线前确认监控和回滚开关。',
  ),
  memoryDoc(
    'zh-api.md',
    'reference',
    '接口延迟排查',
    'API 性能看板',
    '记录服务响应时间和告警入口。',
  ),
  memoryDoc(
    'ja-auth.md',
    'project',
    '認証設定ガイド',
    'ユーザーログイン構成',
    'セッション設定の確認手順。',
  ),
  memoryDoc(
    'ja-deploy.md',
    'reference',
    'デプロイ手順',
    'リリース運用',
    '本番反映前の確認事項。',
  ),
  memoryDoc(
    'ko-deploy.md',
    'project',
    '배포 절차',
    '릴리스 체크리스트',
    '운영 반영 전에 모니터링을 확인한다.',
  ),
  memoryDoc(
    'ko-auth.md',
    'reference',
    '인증 설정',
    '로그인 문제 해결',
    '세션 만료와 권한 구성을 확인한다.',
  ),
  memoryDoc(
    'en-release.md',
    'project',
    'Release process',
    'Production deployment checklist',
    'Verify monitoring before shipping.',
  ),
  memoryDoc(
    'en-style.md',
    'user',
    'Response preferences',
    'Concise answer style',
    'Keep explanations direct.',
  ),
  memoryDoc(
    'mixed-api.md',
    'reference',
    'Qwen API 限流',
    'Rate limit dashboard',
    '检查 quota 和请求速率。',
  ),
  memoryDoc(
    'body-only.md',
    'feedback',
    'Operational notes',
    'Miscellaneous guidance',
    'Emergency rollback procedures require owner approval.',
  ),
  memoryDoc(
    'ja-hiragana.md',
    'user',
    'よくあるしつもん',
    'ひらがなだけでかいたあんない',
    'ひらがなのとうこにそなえたきろく。',
  ),
];

// 【補足】[ケース名, 問い合わせ, 1 位に来るべきファイル名（null なら何も返さない）] の表。
// `[name: string, ...]` はラベル付きタプル型（ラベルは可読性のためだけで実行時には影響しない）。
// 全角英数字（ＱＷＥＮ）は NFKC 正規化で半角と一致すること、1 文字の CJK や 2 文字の ASCII
// （go）はノイズとして無視されることも含む。
const multilingualRecallCases: Array<
  [name: string, query: string, expectedFilename: string | null]
> = [
  ['Chinese title', '生产部署', 'zh-deploy.md'],
  ['Chinese description', '发布检查', 'zh-deploy.md'],
  ['Chinese API title', '接口延迟', 'zh-api.md'],
  ['Chinese troubleshooting', '延迟排查', 'zh-api.md'],
  ['Chinese mixed ASCII', 'API 延迟', 'zh-api.md'],
  ['Japanese Han title', '認証設定', 'ja-auth.md'],
  ['Japanese Katakana description', 'ログイン構成', 'ja-auth.md'],
  ['Japanese prolonged sound mark', 'ユーザー', 'ja-auth.md'],
  ['Japanese Katakana title', 'デプロイ手順', 'ja-deploy.md'],
  ['Japanese release description', 'リリース運用', 'ja-deploy.md'],
  ['Japanese Hiragana-only query', 'よくあるしつもん', 'ja-hiragana.md'],
  ['Korean title', '배포 절차', 'ko-deploy.md'],
  ['Korean description', '릴리스 체크', 'ko-deploy.md'],
  ['Korean auth title', '인증 설정', 'ko-auth.md'],
  ['Korean login description', '로그인 문제', 'ko-auth.md'],
  ['English title', 'release process', 'en-release.md'],
  ['English description', 'production deployment', 'en-release.md'],
  ['English style description', 'concise answer', 'en-style.md'],
  ['English preference title', 'response preferences', 'en-style.md'],
  ['Mixed-language title', 'qwen api 限流', 'mixed-api.md'],
  ['Mixed-language description', 'rate limit', 'mixed-api.md'],
  ['Mixed ASCII and Han', 'API 限流', 'mixed-api.md'],
  ['Body-only English', 'rollback procedures', 'body-only.md'],
  ['Body-only phrase', 'emergency rollback', 'body-only.md'],
  ['NFKC full-width API', 'ＱＷＥＮ ＡＰＩ', 'mixed-api.md'],
  [
    'NFKC full-width English',
    'ＰＲＯＤＵＣＴＩＯＮ deployment',
    'en-release.md',
  ],
  ['No lexical match', 'vector database', null],
  ['Single Han character', '部', null],
  ['Single Japanese character', '認', null],
  ['Single Hangul character', '배', null],
  ['Short ASCII token', 'go', null],
  ['Unrelated English terms', 'empty mismatch', null],
];

describe('auto-memory relevant recall', () => {
  // 【補足】bodyPresentVersions: 「会話履歴に既に本文が含まれているメモリ」の参照名 → mtime の Map。
  // MemoryManager.getBodyPresentVersionsInHistory のモックがこれを返し、本文を再掲せずプレースホルダーに
  // するかどうかの判定に使われる。config は構造化（structured）モード・fast model ありが既定。
  const bodyPresentVersions = new Map<string, number>();
  const config = {
    getFastModel: vi.fn().mockReturnValue('fast-model'),
    getMemoryRecallMode: vi.fn().mockReturnValue('structured'),
    getMemoryManager: vi.fn().mockReturnValue({
      getBodyPresentVersionsInHistory: vi
        .fn()
        .mockReturnValue(bodyPresentVersions),
    }),
  } as unknown as Config;

  beforeEach(() => {
    vi.clearAllMocks();
    bodyPresentVersions.clear();
    vi.mocked(config.getFastModel).mockReturnValue('fast-model');
    vi.mocked(config.getMemoryRecallMode).mockReturnValue('structured');
    mockSnapshot(docs);
    vi.mocked(scanAllAutoMemoryTopicDocuments).mockResolvedValue(docs);
    vi.mocked(scanAllUserAutoMemoryTopicDocuments).mockResolvedValue([]);
    vi.mocked(rereadAutoMemoryDocument).mockImplementation(async (doc) => doc);
  });

  // 【補足】決定的スコアリングの基本: 一致する文書だけを返し、無関係な問い合わせでは空を返す。
  it('selects matching documents in heuristic mode', () => {
    expect(
      selectRelevantAutoMemoryDocuments('check the latency dashboard', docs),
    ).toEqual([docs[0]]);
    expect(
      selectRelevantAutoMemoryDocuments('unrelated weather', docs),
    ).toEqual([]);
  });

  // 【補足】同じテキストがメタデータの複数フィールドに重複している場合に二重加点しないことを検証する。
  // (1) 旧形式の usage_scenarios の代替値（description を 64 文字で切ったもの）による二重加点
  // (2) タイトルと同じキーワードによる二重加点
  // のどちらでも、本当に一致の多い文書（タイトル一致 / タイトル + 説明の一致）が上位に来ること。
  it('does not double-score text echoed across metadata fields', () => {
    const parseDoc = (
      relativePath: string,
      frontmatter: string[],
    ): ScannedAutoMemoryDocument => {
      const doc = parseAutoMemoryTopicDocument(
        `/tmp/${relativePath}`,
        ['---', ...frontmatter, '---', '', 'unrelated body text'].join('\n'),
        1,
        relativePath,
        'project',
      );
      expect(doc).not.toBeNull();
      return doc!;
    };

    // >64 chars: the legacy usage_scenarios fallback is the description cut
    // at 64 chars, which can never string-equal the full description.
    // （64 文字超にする: 旧形式の usage_scenarios の代替値は description を 64 文字で切ったものなので、
    // 完全な description と文字列として等しくなることはない。）
    const description = `tersemarker ${'x'.repeat(70)}`;
    const echoDoc = parseDoc('echo.md', [
      'type: project',
      'name: Unrelated name',
      `description: ${description}`,
    ]);
    expect(echoDoc.usageScenarios).toHaveLength(1);
    const titleDoc = parseDoc('title.md', [
      'type: project',
      'name: tersemarker handbook',
      'description: Completely unrelated operational text',
      'usage_scenarios: []',
    ]);
    // Pre-fix the echoed scenario scored the same text a second time (+3),
    // outranking the exact title match.
    // （修正前は、重複したシナリオが同じテキストをもう一度採点し（+3）、タイトルの完全一致より上位になっていた。）
    expect(
      selectRelevantAutoMemoryDocuments('tersemarker', [echoDoc, titleDoc]),
    ).toEqual([titleDoc, echoDoc]);

    const dupKeywordDoc = parseDoc('dup-keyword.md', [
      'type: project',
      'name: tersemarker',
      'description: Completely unrelated operational text',
      'keywords:',
      '  - tersemarker',
      'usage_scenarios: []',
    ]);
    const richDoc = parseDoc('rich.md', [
      'type: project',
      'name: tersemarker notes',
      'description: tersemarker in the description',
      'usage_scenarios: []',
    ]);
    // Pre-fix the title-duplicating keyword scored 4+4=8, beating the
    // title+description 4+3=7 of a genuinely richer match.
    // （修正前は、タイトルと重複するキーワードが 4+4=8 点となり、本当に一致の多い
    // タイトル + 説明の 4+3=7 点に勝っていた。）
    expect(
      selectRelevantAutoMemoryDocuments('tersemarker', [
        dupKeywordDoc,
        richDoc,
      ]),
    ).toEqual([richDoc, dupKeywordDoc]);
  });

  // 【補足】構造化モードの走査でも件数上限なし（uncapped: true）で全メモリを対象にすることを検証。
  it('scans the structured memory universe uncapped like the legacy branch', async () => {
    await resolveRelevantAutoMemoryPromptForQuery('/tmp/project', 'latency', {
      config,
    });

    expect(scanAutoMemorySnapshot).toHaveBeenCalledWith(
      '/tmp/project',
      expect.objectContaining({ uncapped: true }),
    );
  });

  // 【補足】タイトル・説明・本文に一致が無くても、keywords や usageScenarios の一致で選ばれることを検証。
  it('uses keywords and usage scenarios in heuristic mode', () => {
    const metadataOnlyDoc: ScannedAutoMemoryDocument = {
      ...docs[1]!,
      title: 'Operational note',
      description: 'Durable operational context',
      keywords: ['provider fallback'],
      usageScenarios: ['diagnosing selector failures'],
      body: 'No matching query terms in this body.',
    };

    expect(
      selectRelevantAutoMemoryDocuments('provider fallback', [metadataOnlyDoc]),
    ).toEqual([metadataOnlyDoc]);
    expect(
      selectRelevantAutoMemoryDocuments('diagnosing selector failures', [
        metadataOnlyDoc,
      ]),
    ).toEqual([metadataOnlyDoc]);
  });

  // 【補足】usageScenarios が description と同じ文字列でも加点が増えず、同点（入力順）になることを検証。
  it('does not score a description twice through its legacy scenario fallback', () => {
    const single = memoryDoc(
      'single.md',
      'reference',
      'Operational note',
      'shared match',
      '',
    );
    const duplicated = {
      ...single,
      filename: 'duplicated.md',
      filePath: '/tmp/duplicated.md',
      relativePath: 'duplicated.md',
      usageScenarios: ['shared match'],
    };

    expect(
      selectRelevantAutoMemoryDocuments('shared match', [single, duplicated]),
    ).toEqual([single, duplicated]);
  });

  // 【補足】中国語のメタデータに対する一致を検証。CJK は 2 文字ずつのバイグラム（bigram）に分割されるので、
  // 「集成测试」「数据库」などの部分一致で選ばれ、共通のバイグラムが無い問い合わせでは選ばれない。
  it('matches Chinese metadata in heuristic mode', () => {
    const chineseDoc: ScannedAutoMemoryDocument = {
      ...docs[1]!,
      title: '发布说明',
      description: '数据库集成测试必须连接真实服务',
      keywords: ['数据库测试', '真实依赖'],
      usageScenarios: ['排查集成测试失败'],
      body: '不要使用数据库 mock。',
    };

    expect(
      selectRelevantAutoMemoryDocuments('集成测试为什么不能使用模拟数据库', [
        chineseDoc,
      ]),
    ).toEqual([chineseDoc]);
    expect(
      selectRelevantAutoMemoryDocuments('前端按钮应该使用什么颜色', [
        chineseDoc,
      ]),
    ).toEqual([]);
  });

  // 【補足】2 文字の中国語（召回）の一致と、全角「ＡＰＩ」が NFKC 正規化で「API」と一致することを検証。
  it('matches two-character Chinese terms and NFKC-normalized metadata', () => {
    const normalizedDoc: ScannedAutoMemoryDocument = {
      ...docs[1]!,
      title: '召回检查',
      description: 'ＡＰＩ 调用记录',
      keywords: ['召回'],
      usageScenarios: [],
      body: '',
    };

    expect(
      selectRelevantAutoMemoryDocuments('检查记忆召回效果', [normalizedDoc]),
    ).toEqual([normalizedDoc]);
    expect(
      selectRelevantAutoMemoryDocuments('API 调用为什么失败', [normalizedDoc]),
    ).toEqual([normalizedDoc]);
  });

  // 【補足】空白だけ・無関係な問い合わせでは何も返さないことを検証。
  it('returns no heuristic matches for empty or unrelated queries', () => {
    expect(selectRelevantAutoMemoryDocuments('   ', docs)).toEqual([]);
    expect(
      selectRelevantAutoMemoryDocuments('unrelated weather question', docs),
    ).toEqual([]);
  });

  // 【補足】上の多言語ケース表を 1 行ずつ実行し、1 位のファイル名（または空結果）を検証する。
  it.each(multilingualRecallCases)('%s', (_name, query, expectedFilename) => {
    const selected = selectRelevantAutoMemoryDocuments(query, multilingualDocs);

    if (expectedFilename === null) {
      expect(selected).toEqual([]);
    } else {
      expect(selected[0]?.filename).toBe(expectedFilename);
    }
  });

  // 【補足】問い合わせ側だけでなく文書側（全角のタイトル）も正規化されてから比較されることを検証。
  it('normalizes document text before matching', () => {
    expect(
      selectRelevantAutoMemoryDocuments('API', [
        memoryDoc('fw-api.md', 'reference', 'ＡＰＩ', '', ''),
      ])[0]?.filename,
    ).toBe('fw-api.md');
  });

  // 【補足】タイトル・説明の一致は本文の一致より重く評価されることを検証する。
  // 2 つ目は、本文一致の文書が type キーワード（user: background 等）の加点を得ても、タイトル一致に勝てないことを確認。
  it('weights each title and description match above a body match', () => {
    const bodyMatch = memoryDoc(
      'body.md',
      'reference',
      'General notes',
      'Miscellaneous',
      'Latency dashboard troubleshooting.',
    );
    const titleMatch = memoryDoc(
      'title.md',
      'reference',
      'Latency dashboard',
      'Troubleshooting reference',
      'General notes.',
    );

    expect(
      selectRelevantAutoMemoryDocuments('latency dashboard', [
        bodyMatch,
        titleMatch,
      ])[0]?.filename,
    ).toBe('title.md');

    expect(
      selectRelevantAutoMemoryDocuments('user preferences background role', [
        memoryDoc('body.md', 'user', '', '', 'Background'),
        memoryDoc('title.md', 'project', 'Background', '', ''),
      ])[0]?.filename,
    ).toBe('title.md');
  });

  // 【補足】種別（type）ごとのキーワード加点は、語彙の一致がある文書にだけ適用されることを検証。
  it('applies type boosts only after a lexical match', () => {
    const userDoc = memoryDoc(
      'user-cadence.md',
      'user',
      'Cadence summary',
      '',
      '',
    );
    const projectDoc = memoryDoc(
      'project-cadence.md',
      'project',
      'Cadence summary',
      '',
      '',
    );

    // Both docs tie on lexical score for 'cadence'; the 'preference' token
    // boosts only the user-typed doc, so it must win. Without the boost the
    // docs would also tie on mtime and input order would surface the project
    // doc instead.
    // （両文書は 'cadence' で語彙スコアが同点になる。'preference' トークンは user 種別の文書だけを
    // 加点するので、user の文書が勝たなければならない。加点が無ければ両文書は mtime でも同点になり、
    // 入力順により project の文書が上に来てしまう。）
    const selected = selectRelevantAutoMemoryDocuments('cadence preference', [
      projectDoc,
      userDoc,
    ]);

    expect(selected[0]?.filename).toBe('user-cadence.md');
    // Type keywords alone never surface a doc without a lexical match.
    // （種別キーワードだけでは、語彙の一致が無い文書が選ばれることはない。）
    expect(selectRelevantAutoMemoryDocuments('preference', [userDoc])).toEqual(
      [],
    );
  });

  // 【補足】キリル文字・ギリシャ文字・アクセント付きラテン文字も単語としてトークン化されることを検証。
  it('tokenizes alphabetic scripts outside ASCII and CJK', () => {
    // `[a-z0-9]{3,}` produced no tokens at all for these, so the
    // deterministic path was unconditionally silent — no fast result, and a
    // silent selector-failure fallback.
    // （`[a-z0-9]{3,}` ではこれらからトークンが一つも作られなかったので、決定的経路は無条件に
    // 沈黙していた — fast 結果も無く、セレクター失敗時のフォールバックも沈黙していた。）
    const cyrillic = memoryDoc(
      'ru.md',
      'project',
      'Процесс развёртывания',
      '',
      '',
    );
    const greek = memoryDoc('el.md', 'reference', 'Ρύθμιση σύνδεσης', '', '');
    const accented = memoryDoc('fr.md', 'project', 'Démarrage à froid', '', '');
    const docs = [cyrillic, greek, accented];

    expect(
      selectRelevantAutoMemoryDocuments('развёртывания', docs)[0]?.filename,
    ).toBe('ru.md');
    expect(
      selectRelevantAutoMemoryDocuments('σύνδεσης', docs)[0]?.filename,
    ).toBe('el.md');
    expect(
      selectRelevantAutoMemoryDocuments('démarrage', docs)[0]?.filename,
    ).toBe('fr.md');
  });

  // 【補足】ラテン文字と CJK が連続していても別トークンに分割され、それぞれの文書に一致することを検証。
  it('does not let a Latin run swallow the CJK that follows it', () => {
    // `\p{L}` also matches Han, so a naive alphabetic class would tokenize
    // `abc漢字` as one run and stop matching either half on its own.
    // （`\p{L}`（Unicode の「文字」カテゴリ）は漢字にも一致するので、素朴なアルファベットの文字クラスでは
    // `abc漢字` が 1 つの連続としてトークン化され、どちらの半分も単独では一致しなくなってしまう。）
    const latin = memoryDoc('latin.md', 'reference', 'abc', '', '');
    const han = memoryDoc('han.md', 'reference', '漢字', '', '');

    expect(
      selectRelevantAutoMemoryDocuments('abc漢字', [latin, han]).map(
        (doc) => doc.filename,
      ),
    ).toEqual(['latin.md', 'han.md']);
  });

  // 【補足】3 文字未満の単語（go、до）はノイズとしてトークンにしない（多言語化後も維持）ことを検証。
  it('still ignores runs shorter than three characters', () => {
    const doc = memoryDoc('go.md', 'reference', 'go go go', '', '');

    expect(selectRelevantAutoMemoryDocuments('go', [doc])).toEqual([]);
    // Two Cyrillic letters are below the threshold for the same reason.
    // （同じ理由で、2 文字のキリル文字もしきい値未満となる。）
    expect(
      selectRelevantAutoMemoryDocuments('до', [
        memoryDoc('ru.md', 'reference', 'до свидания', '', ''),
      ]),
    ).toEqual([]);
  });

  // 【補足】スコア同点時は種別ではなく新しさ（mtime の降順）で並ぶことを検証する。
  it('breaks score ties by recency, not by document type', () => {
    // Every type carries the same title, so the only thing separating these
    // documents is the tie-break. An alphabetical type comparison orders them
    // feedback < project < reference < user, which pushes user memory out of
    // the two-document fast result entirely.
    // （どの種別も同じタイトルを持つので、これらの文書を区別するのは同点時の並び順だけである。
    // 種別をアルファベット順で比較すると feedback < project < reference < user の順になり、
    // user のメモリが 2 文書だけの fast 結果から完全に押し出されてしまう。）
    const withMtime = (
      doc: ScannedAutoMemoryDocument,
      mtimeMs: number,
    ): ScannedAutoMemoryDocument => ({ ...doc, mtimeMs });
    const docs = [
      withMtime(memoryDoc('fb.md', 'feedback', 'Deploy notes', '', ''), 10),
      withMtime(memoryDoc('pr.md', 'project', 'Deploy notes', '', ''), 20),
      withMtime(memoryDoc('rf.md', 'reference', 'Deploy notes', '', ''), 30),
      withMtime(memoryDoc('us.md', 'user', 'Deploy notes', '', ''), 40),
    ];

    expect(
      selectRelevantAutoMemoryDocuments('deploy', docs).map(
        (doc) => doc.filename,
      ),
    ).toEqual(['us.md', 'rf.md', 'pr.md', 'fb.md']);

    // The fast path takes only the first MAX_FAST_RECALL_DOCS, so the
    // tie-break decides whether user memory reaches the model at all.
    // （fast 経路は先頭 MAX_FAST_RECALL_DOCS 件しか取らないので、同点時の並び順が user のメモリが
    // そもそもモデルに届くかどうかを決める。）
    expect(
      selectRelevantAutoMemoryDocuments('deploy', docs)
        .slice(0, MAX_FAST_RECALL_DOCS)
        .map((doc) => doc.type),
    ).toContain('user');
  });

  // 【補足】スコアも mtime も同点なら入力順（プロジェクト優先）が保たれることを検証。
  it('falls back to input order when score and recency both tie', () => {
    // Project-level documents are concatenated ahead of user-level ones in
    // `resolveRelevantAutoMemoryPromptForQuery`; the stable sort is what
    // preserves that precedence once every ranking key has tied.
    // （`resolveRelevantAutoMemoryPromptForQuery` ではプロジェクト単位の文書がユーザー単位の文書の前に
    // 連結される。すべての順位付けキーが同点になったとき、その優先順位を保つのは安定ソートである。）
    const projectDoc = memoryDoc('p.md', 'project', 'Deploy notes', '', '');
    const userDoc = memoryDoc('u.md', 'user', 'Deploy notes', '', '');

    expect(
      selectRelevantAutoMemoryDocuments('deploy', [projectDoc, userDoc])[0]
        ?.filename,
    ).toBe('p.md');
  });

  // 【補足】長い問い合わせはトークン数に上限（64）があり、先頭側と末尾側から半分ずつ残すことを検証する。
  // 漢字 100 文字 + ASCII 100 語の問い合わせで、先頭（query-start）と末尾（query-end）の一致は残り、
  // 中央（query-middle）の一致は切り捨てられる。
  it('bounds long mixed queries while retaining their actual text edges', () => {
    const codePoints = Array.from({ length: 100 }, (_, index) =>
      String.fromCodePoint(0x4e00 + index),
    );
    const asciiTokens = Array.from(
      { length: 100 },
      (_, index) => `token${String(index).padStart(3, '0')}`,
    );
    const selected = selectRelevantAutoMemoryDocuments(
      `${codePoints.join('')} ${asciiTokens.join(' ')}`,
      [
        memoryDoc(
          'query-start.md',
          'reference',
          codePoints.slice(0, 2).join(''),
          '',
          '',
        ),
        memoryDoc(
          'query-middle.md',
          'reference',
          codePoints.slice(49, 51).join(''),
          '',
          '',
        ),
        memoryDoc('query-end.md', 'reference', asciiTokens.at(-1)!, '', ''),
      ],
    );

    expect(selected.map((doc) => doc.filename)).toEqual([
      'query-start.md',
      'query-end.md',
    ]);
  });

  // 【補足】末尾付近で再登場したトークンは「末尾側」として扱われ（重複を更新）、切り捨てられないことを検証。
  it('refreshes repeated tokens near the query tail', () => {
    const tokens = Array.from(
      { length: 65 },
      (_, index) => `token${String(index).padStart(3, '0')}`,
    );
    const selected = selectRelevantAutoMemoryDocuments(
      [...tokens.slice(0, 64), tokens[32], tokens[64]].join(' '),
      [
        memoryDoc('repeated.md', 'reference', tokens[32], '', ''),
        memoryDoc('stale.md', 'reference', tokens[33], '', ''),
        memoryDoc('last.md', 'reference', tokens[64], '', ''),
      ],
    ).map((doc) => doc.filename);

    expect(selected).toContain('repeated.md');
    expect(selected).toContain('last.md');
    expect(selected).not.toContain('stale.md');
  });

  // 【補足】本文のうちプロンプトに載る範囲（先頭 1,200 文字）より後ろの一致は採点しないことを検証。
  it('does not score body text outside the surfaced prompt window', () => {
    const doc = memoryDoc(
      'late-body.md',
      'reference',
      'General notes',
      '',
      `${'x'.repeat(1_200)}late marker`,
    );

    expect(selectRelevantAutoMemoryDocuments('late marker', [doc])).toEqual([]);
  });

  // 【補足】第 4 引数 false（旧 legacy モード: 構造化メタデータを使わない）では本文の一致で選ばれることを検証。
  it('preserves Main body scoring in legacy mode', () => {
    const bodyOnly = memoryDoc(
      'legacy-body.md',
      'reference',
      'General note',
      '',
      '接口延迟排查入口。',
    );

    expect(
      selectRelevantAutoMemoryDocuments('延迟排查', [bodyOnly], 5, false),
    ).toEqual([bodyOnly]);
  });

  // 【補足】legacy モードではメモリツリー（目次）を作らず、モデルが選んだ文書の本文を「## Relevant memory」に載せることを検証。
  it('returns selector-selected memory bodies in legacy mode without a tree', async () => {
    vi.mocked(config.getMemoryRecallMode).mockReturnValue('legacy');
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([
      docs[0]!,
    ]);

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'check the latency dashboard',
      { config },
    );

    expect(result.treeSnapshot).toBeUndefined();
    expect(result.prompt).toContain('## Relevant memory');
    expect(result.prompt).toContain('grafana.internal/d/api-latency');
    expect(result.prompt).not.toContain('Complete memory tree');
  });

  // 【補足】legacy モードの走査に、フォルダー信頼の判定結果とプロジェクトメモリの所有者（owner）が渡されることを検証。
  it('threads folder trust and the owner into the legacy project scan', async () => {
    // The repo-local root only joins the scan for a trusted folder; an
    // untrusted folder must not have repo-shipped memory injected.
    // （リポジトリ内のローカルルートは信頼されたフォルダーの場合にだけ走査に加わる。信頼されていない
    // フォルダーでは、リポジトリに同梱されたメモリを注入してはならない（悪意あるリポジトリ対策）。）
    vi.mocked(config.getMemoryRecallMode).mockReturnValue('legacy');
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([]);
    const owner = { cwd: '/tmp/launch', memoryBaseDir: '/tmp/memory' };
    const trusting = {
      ...config,
      isTrustedFolder: vi.fn().mockReturnValue(true),
      getProjectMemoryOwner: () => owner,
    } as unknown as Config;
    const distrusting = {
      ...trusting,
      isTrustedFolder: vi.fn().mockReturnValue(false),
    } as unknown as Config;

    await resolveRelevantAutoMemoryPromptForQuery('/tmp/project', 'query', {
      config: trusting,
    });
    // Fourth argument: the recall scan is best-effort per root — one
    // unlistable repo-local root must not discard the healthy roots.
    // （第 4 引数: リコールの走査はルートごとのベストエフォート — 列挙できないリポジトリ内ルートが
    // 1 つあっても、正常なルートを捨ててはならない。）
    // 【補足】引数の並び: (projectRoot, documentCache, isTrustedFolder, bestEffort, owner)。
    expect(scanAllAutoMemoryTopicDocuments).toHaveBeenLastCalledWith(
      '/tmp/project',
      undefined,
      true,
      true,
      owner,
    );

    await resolveRelevantAutoMemoryPromptForQuery('/tmp/project', 'query', {
      config: distrusting,
    });
    expect(scanAllAutoMemoryTopicDocuments).toHaveBeenLastCalledWith(
      '/tmp/project',
      undefined,
      false,
      true,
      owner,
    );
  });

  // 【補足】legacy モードでは、既に提示済み（excludedFilePaths）の文書をモデル候補からも結果からも除外することを検証。
  it('preserves legacy exclusion of memory bodies already surfaced', async () => {
    vi.mocked(config.getMemoryRecallMode).mockReturnValue('legacy');
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([]);

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'check the latency dashboard',
      { config, excludedFilePaths: [docs[0]!.filePath] },
    );

    expect(result.selectedDocs).toEqual([]);
    expect(result.prompt).toBe('');
    expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledWith(
      config,
      'check the latency dashboard',
      expect.not.arrayContaining([docs[0]]),
      5,
      [],
      undefined,
    );
  });

  // 【補足】選ばれた文書の同じバージョン（mtime 一致）の本文が既に会話履歴にある場合、本文の代わりに
  // 「[内容已在当前上下文]」（内容は既に現在のコンテキストにある）というプレースホルダーを出すことを検証。
  // トークン節約のため。キーワードは表示し、説明（摘要）は省く。
  it('uses a placeholder only when the selected body version is present', async () => {
    mockSnapshot(docs);
    bodyPresentVersions.set('project:reference.md', docs[0]!.mtimeMs);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([
      docs[0],
    ]);

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'check the latency dashboard',
      { config },
    );

    expect(result.prompt).toContain(
      '[内容已在当前上下文] [project:reference.md]',
    );
    expect(result.prompt).toContain('关键词：latency dashboard');
    expect(result.prompt).not.toContain('Dashboards and external docs');
  });

  // 【補足】履歴に本文が無い（圧縮等で追い出された）場合はプレースホルダーを使わず、摘要（説明）を出すことを検証。
  it('does not use a placeholder for a body evicted from history', async () => {
    mockSnapshot(docs);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([
      docs[0],
    ]);

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'check the latency dashboard',
      { config },
    );

    expect(result.prompt).not.toContain('[内容已在当前上下文]');
    expect(result.prompt).toContain('摘要：Dashboards and external docs');
  });

  // 【補足】fast 結果（onFastResult で先に公開するもの）には、メタデータでの強い一致だけを入れ、
  // 本文だけの一致は入れないことを検証。ツリー全体（Complete memory tree）のプロンプトは常に含まれる。
  it('publishes only strong metadata matches in the fast focused subtree', async () => {
    const bodyOnly = memoryDoc(
      'body-only-fast.md',
      'reference',
      'General operational note',
      '',
      'rare rollback marker',
    );
    mockSnapshot([bodyOnly]);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([]);
    const onFastResult = vi.fn();

    await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'rare rollback marker',
      { config, onFastResult },
    );

    expect(onFastResult).toHaveBeenCalledOnce();
    expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([]);
    expect(onFastResult.mock.calls[0]?.[0].treeSnapshot.routerPrompt).toContain(
      'Complete memory tree',
    );
  });

  // 【補足】保存済みキーワードと完全一致する語句が問い合わせにあれば、fast 結果に入ることを検証。
  it('admits an exact stored keyword to the fast focused subtree', async () => {
    const exact = {
      ...docs[0]!,
      keywords: ['provider fallback'],
    };
    mockSnapshot([exact]);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([]);
    const onFastResult = vi.fn();

    await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'We hit provider fallback again.',
      { config, onFastResult },
    );

    expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([exact]);
    expect(onFastResult.mock.calls[0]?.[0].focusedPrompt).toContain(
      '[project:reference.md]',
    );
  });

  // 【補足】短いキーワード（ai）が長い単語の一部（explain）に含まれるだけでは強い一致としないことを検証。
  it('does not treat a short keyword as a substring of a larger word', async () => {
    const shortKeyword = {
      ...docs[0]!,
      description: 'Explain notes',
      keywords: ['ai'],
    };
    mockSnapshot([shortKeyword]);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([]);
    const onFastResult = vi.fn();

    await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'explain this behavior',
      { config, onFastResult },
    );

    expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([]);
  });

  // 【補足】履歴にある本文が古いバージョン（mtime が異なる）の文書は、fast 結果の先頭に優先して載せ、
  // 「[内容已更新，需要重新读取]」（内容が更新された、読み直しが必要）と表示することを検証。
  it('prioritizes a lexically matched memory whose body version is stale', async () => {
    const stale = {
      ...docs[0]!,
      title: 'Fork setup',
      description: 'Repository migration notes',
      keywords: [],
      usageScenarios: [],
      mtimeMs: 42,
    };
    const strong = {
      ...docs[1]!,
      keywords: ['migration update'],
    };
    mockSnapshot([strong, stale]);
    bodyPresentVersions.set('project:reference.md', 41);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([]);
    const onFastResult = vi.fn();

    await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'Check the migration update.',
      { config, onFastResult },
    );

    expect(onFastResult.mock.calls[0]?.[0].selectedDocs[0]).toEqual(stale);
    expect(onFastResult.mock.calls[0]?.[0].focusedPrompt).toContain(
      '[内容已更新，需要重新读取] [project:reference.md]',
    );
  });

  // 【補足】実験フラグ（環境変数 RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT_ENV）有効時、強い一致が
  // 「一意」に 1 件だけなら LLM セレクターを省略して fast 結果をそのまま返す最適化（#13003）のテスト群。
  // 省略してよい条件（一意・本文が履歴に無い・再読込で不変・部分文字列の誤一致でない 等）を外れたら
  // 必ずセレクターを呼ぶことを、多数の境界ケースで固定している。
  // beforeEach でフラグを '1' にし、afterEach で環境変数を削除して他のテストへ漏らさない。
  describe('selector skip on a unique strong hit (#13003)', () => {
    const exact = { ...docs[0]!, keywords: ['provider fallback'] };
    const query = 'We hit provider fallback again.';

    beforeEach(() => {
      process.env[RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT_ENV] = '1';
      vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([]);
    });

    afterEach(() => {
      delete process.env[RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT_ENV];
    });

    it.each([
      ['1', 'keyword', 'provider fallback', query],
      [' TRUE ', 'keyword', 'provider fallback', query],
      ['1', 'title', 'provider fallback', query],
      ['1', 'title', 'api+docs', 'api+docs'],
      ['1', 'title', 'Git文档', '请解释Git文档的格式'],
      ['1', 'keyword', '文档git', '请查看文档git的格式'],
      ['1', 'title', '生产部署', '检查生产部署流程'],
      ['1', 'title', '生产部署', 'abc生产部署xyz'],
    ])(
      // 【補足】パラメータ化: フラグ値（'1' や前後空白付きの ' TRUE ' も有効）、一致するフィールド（keyword / title）、
      // 値、問い合わせの組み合わせで、セレクターが呼ばれず、結果が一意の強い一致 1 件になり、
      // strategy='heuristic'・selectorSkipped=true がテレメトリにも記録されることを検証する。
      // CJK と ASCII が隣接するケース（请解释Git文档的格式 等）も強い一致として扱われる。
      'skips the selector with flag %s and a %s hit %s in %s',
      async (flag, field, value, searchQuery) => {
        process.env[RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT_ENV] = flag;
        const hit =
          field === 'title'
            ? { ...exact, title: value, keywords: [] }
            : { ...exact, keywords: [value] };
        // docs[1] is a weaker candidate the selector could have added; the skip
        // narrows proactive injection to the unique strong hit on purpose.
        // （docs[1] はセレクターなら追加したかもしれない弱い候補。省略時は意図的に、先回りの
        // 注入を一意の強い一致だけに絞り込む。）
        mockSnapshot([hit, docs[1]!]);
        const onFastResult = vi.fn();

        const result = await resolveRelevantAutoMemoryPromptForQuery(
          '/tmp/project',
          searchQuery,
          { config, onFastResult },
        );

        expect(selectRelevantAutoMemoryDocumentsByModel).not.toHaveBeenCalled();
        expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([hit]);
        expect(result.selectedDocs).toEqual([hit]);
        expect(result.strategy).toBe('heuristic');
        expect(result.selectorSkipped).toBe(true);
        expect(result.treeSnapshot).toBe(
          onFastResult.mock.calls[0]?.[0].treeSnapshot,
        );
        expect(vi.mocked(logMemoryRecall)).toHaveBeenLastCalledWith(
          config,
          expect.objectContaining({
            strategy: 'heuristic',
            selector_skipped: true,
            selector_duration_ms: 0,
          }),
        );
      },
    );

    it.each([undefined, '0'])(
      // 【補足】フラグ未設定または '0' ならセレクターを呼び、テレメトリには selector_skipped=false を記録することを検証。
      'keeps the selector when the knob is %s',
      async (flag) => {
        if (flag === undefined) {
          delete process.env[RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT_ENV];
        } else {
          process.env[RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT_ENV] = flag;
        }
        mockSnapshot([exact, docs[1]!]);

        const result = await resolveRelevantAutoMemoryPromptForQuery(
          '/tmp/project',
          query,
          { config, onFastResult: vi.fn() },
        );

        expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
        expect(result.selectorSkipped).toBeUndefined();
        expect(vi.mocked(logMemoryRecall)).toHaveBeenLastCalledWith(
          config,
          expect.objectContaining({ selector_skipped: false }),
        );
      },
    );

    // 【補足】legacy モードではフラグ有効でもテレメトリの selector_skipped を未設定のままにすることを検証。
    it('leaves selector_skipped unset for a legacy-mode recall even with the knob on', async () => {
      // The skip guard does not exist in legacy mode, so the recall has no
      // skip decision to report; a constant `false` would mix into the
      // experiment's control series.
      // （legacy モードには省略判定そのものが無いので、このリコールには報告すべき省略判定が無い。
      // 定数 `false` を記録すると、実験の対照群（control series）に混入してしまう。）
      process.env[RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT_ENV] = '1';
      vi.mocked(config.getMemoryRecallMode).mockReturnValue('legacy');

      await resolveRelevantAutoMemoryPromptForQuery('/tmp/project', query, {
        config,
        onFastResult: vi.fn(),
      });

      const event = vi.mocked(logMemoryRecall).mock.calls.at(-1)?.[1] as {
        selector_skipped?: boolean;
      };
      expect(event.selector_skipped).toBeUndefined();
    });

    // 【補足】文書が 0 件で早期終了した場合、selector_skipped は未設定（strategy='none'）であることを検証。
    it('leaves selector_skipped unset when an empty corpus short-circuits the recall', async () => {
      // The short circuit at the top of the entry point never reaches the
      // selector, so the recall made no skip decision. `false` here would read
      // as "the selector ran and was not skipped" and would put a trivially
      // fast recall into the ablation's control arm, which the treatment arm
      // structurally cannot contain — a skip requires exactly one candidate.
      //
      // 日本語
      // エントリポイント冒頭の短絡処理はセレクターに到達しないので、このリコールは省略判定を
      // していない。ここで `false` を記録すると「セレクターが動いて省略されなかった」と読めてしまい、
      // 自明に速いリコールをアブレーション（ablation）の対照群に入れることになる。処置群は構造上
      // それを含みえない — 省略にはちょうど 1 件の候補が必要だからだ。
      mockSnapshot([]);

      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        'We hit provider fallback again.',
        { config, onFastResult: vi.fn() },
      );

      expect(selectRelevantAutoMemoryDocumentsByModel).not.toHaveBeenCalled();
      expect(result.strategy).toBe('none');
      const event = vi.mocked(logMemoryRecall).mock.calls.at(-1)?.[1] as {
        selector_skipped?: boolean;
      };
      expect(event.selector_skipped).toBeUndefined();
    });

    // 【補足】空白だけの問い合わせで早期終了した場合も selector_skipped は未設定であることを検証。
    it('leaves selector_skipped unset for a whitespace-only query', async () => {
      mockSnapshot([exact]);

      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        '   ',
        { config, onFastResult: vi.fn() },
      );

      expect(selectRelevantAutoMemoryDocumentsByModel).not.toHaveBeenCalled();
      expect(result.strategy).toBe('none');
      const event = vi.mocked(logMemoryRecall).mock.calls.at(-1)?.[1] as {
        selector_skipped?: boolean;
      };
      expect(event.selector_skipped).toBeUndefined();
    });

    // 【補足】一意の強い一致でも、履歴にある本文が古いバージョンなら省略せずセレクターを呼ぶことを検証。
    it('keeps the selector when the unique strong fast document has a stale body', async () => {
      const stale = {
        ...exact,
        mtimeMs: 42,
      };
      mockSnapshot([stale]);
      bodyPresentVersions.set('project:reference.md', 41);
      const onFastResult = vi.fn();

      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        query,
        { config, onFastResult },
      );

      expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([stale]);
      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
      expect(result.selectorSkipped).toBeUndefined();
    });

    it.each(['changed', 'disappeared'])(
      // 【補足】再読込（rereadAutoMemoryDocument）で文書が変更されていた・消えていた場合は省略しないことを検証。
      // 結果には再読込後の最新版（消えていれば何も）が入る。
      'keeps the selector when the unique strong document has %s',
      async (state) => {
        mockSnapshot([exact]);
        const current =
          state === 'changed' ? { ...exact, mtimeMs: exact.mtimeMs + 1 } : null;
        vi.mocked(rereadAutoMemoryDocument).mockResolvedValue(current);
        vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([
          exact,
        ]);

        const result = await resolveRelevantAutoMemoryPromptForQuery(
          '/tmp/project',
          query,
          { config, onFastResult: vi.fn() },
        );

        expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
        expect(result.selectorSkipped).toBeUndefined();
        expect(result.selectedDocs).toEqual(current ? [current] : []);
      },
    );

    // 【補足】再読込の最中に本文が履歴に入った（並行して提示された）場合も省略しないことを検証。
    it('keeps the selector when the strong body enters history during reread', async () => {
      mockSnapshot([exact]);
      vi.mocked(rereadAutoMemoryDocument).mockImplementationOnce(
        async (doc) => {
          bodyPresentVersions.set('project:reference.md', doc.mtimeMs);
          return doc;
        },
      );

      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        query,
        { config, onFastResult: vi.fn() },
      );

      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
      expect(result.selectorSkipped).toBeUndefined();
    });

    // 【補足】説明文への部分一致だけ（タイトル・キーワードの強い一致ではない）では省略しないことを検証。
    it('keeps the selector for a metadata-only substring match', async () => {
      const weak = {
        ...exact,
        title: 'Runtime dashboard',
        keywords: [],
        description: 'provider fallback',
        usageScenarios: [],
      };
      mockSnapshot([weak]);
      const onFastResult = vi.fn();
      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        query,
        { config, onFastResult },
      );
      expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([weak]);
      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
      expect(result.selectorSkipped).toBeUndefined();
    });

    // 【補足】短いタイトル（ai）が長い単語（explain）の内部に一致するだけなら省略しないことを検証。
    it('keeps the selector when a short title only matches inside a larger word', async () => {
      // `ai` sits inside `explain` — the collision the design doc names for
      // keywords. The keyword arm guards it; the skip gate must not accept it
      // through the title arm, because the match then cancels the very model
      // call that would have dropped the memory.
      // （`ai` は `explain` の中にある — 設計文書がキーワードについて挙げている衝突例だ。キーワードの
      // 分岐はこれを防いでいる。省略ゲートはこれをタイトルの分岐経由で受け入れてはならない。
      // そうするとその一致が、まさにそのメモリを落とすはずだったモデル呼び出しを取り消してしまうからだ。）
      const innerSubstringTitle = {
        ...exact,
        title: 'ai',
        keywords: [],
        description: 'provider fallback',
        usageScenarios: [],
      };
      mockSnapshot([innerSubstringTitle]);
      const onFastResult = vi.fn();
      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        'Explain provider fallback.',
        { config, onFastResult },
      );
      // Ranking is untouched: the memory is still published as a fast
      // candidate, it just no longer suppresses the selector.
      // （順位付けは変わらない: メモリは引き続き fast 候補として公開され、ただセレクターを
      // 抑止しなくなるだけである。）
      expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([
        innerSubstringTitle,
      ]);
      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
      expect(result.selectorSkipped).toBeUndefined();
    });

    // 【補足】3 文字以上のタイトル（log）でも単語の内部一致（catalog）だけなら省略しないことを検証。
    it('keeps the selector when a longer title only matches inside a larger word', async () => {
      // `log` sits inside `catalog` and inside `logging`. The keyword arm's
      // boundary rule is gated on 1-2 characters, so the strict title arm has
      // to carry its own: without it the strict and loose arms are byte-identical
      // for every Latin title of three or more characters.
      // （`log` は `catalog` の中にも `logging` の中にもある。キーワード分岐の単語境界ルールは
      // 1〜2 文字の場合にしか適用されないので、厳格なタイトル分岐は独自の境界ルールを持つ必要がある:
      // それが無いと、3 文字以上のすべてのラテン文字タイトルについて厳格な分岐と緩い分岐が
      // バイト単位で同一になってしまう。）
      const innerSubstringTitle = {
        ...exact,
        title: 'log',
        keywords: [],
        description: 'logging conventions',
        usageScenarios: [],
      };
      mockSnapshot([innerSubstringTitle]);
      const onFastResult = vi.fn();
      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        'explain the catalog of our logging setup',
        { config, onFastResult },
      );
      expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([
        innerSubstringTitle,
      ]);
      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
      expect(result.selectorSkipped).toBeUndefined();
    });

    // 【補足】3 文字のキーワード（log）が単語の内部（catalog）にだけ一致する場合は省略しないことを検証。
    it('keeps the selector when a keyword only matches inside a larger word', async () => {
      // `log` sits inside `catalog` — the collision the gate's own rationale
      // names. The keyword arm reached the boundary rule only for one or two
      // characters, so a three-character keyword kept the loose arm.
      // （`log` は `catalog` の中にある — ゲート自身の根拠説明が挙げている衝突例だ。キーワード分岐が
      // 単語境界ルールに到達するのは 1〜2 文字の場合だけだったので、3 文字のキーワードは緩い分岐のままだった。）
      const innerSubstringKeyword = {
        ...exact,
        title: 'Build Notes',
        keywords: ['log'],
        description: 'the builds we ship',
        usageScenarios: [],
      };
      mockSnapshot([innerSubstringKeyword]);
      const onFastResult = vi.fn();
      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        'explain the catalog of our builds',
        { config, onFastResult },
      );
      expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([
        innerSubstringKeyword,
      ]);
      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
      expect(result.selectorSkipped).toBeUndefined();
    });

    // 【補足】複数語のタイトルでも、先頭語が別の単語の内部に一致するだけなら省略しないことを検証。
    it('keeps the selector when a multi-word title matches inside a larger word', async () => {
      // `log conventions` sits inside `catalog conventions`, and a title with
      // a space never reached the strict arm's single-word allowlist.
      // （`log conventions` は `catalog conventions` の中にあり、空白を含むタイトルは厳格な分岐の
      // 単一単語の許可リストに到達しなかった。）
      const innerSubstringTitle = {
        ...exact,
        title: 'log conventions',
        keywords: [],
        description: 'conventions we follow',
        usageScenarios: [],
      };
      mockSnapshot([innerSubstringTitle]);
      const onFastResult = vi.fn();
      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        'explain the catalog conventions we use',
        { config, onFastResult },
      );
      expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([
        innerSubstringTitle,
      ]);
      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
      expect(result.selectorSkipped).toBeUndefined();
    });

    // 【補足】キリル文字のタイトルでも単語の内部一致だけなら省略しないことを検証。
    it('keeps the selector when a non-Latin title matches inside a larger word', async () => {
      // `ток` sits inside `поток`. The strict arm's allowlist was `[a-z0-9]`,
      // so every single-word title outside Latin kept the loose arm.
      // （`ток` は `поток` の中にある。厳格な分岐の許可リストは `[a-z0-9]` だったので、ラテン文字以外の
      // 単一単語のタイトルはすべて緩い分岐のままだった。）
      const innerSubstringTitle = {
        ...exact,
        title: 'ток',
        keywords: [],
        description: 'поток памяти',
        usageScenarios: [],
      };
      mockSnapshot([innerSubstringTitle]);
      const onFastResult = vi.fn();
      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        'объясни поток памяти',
        { config, onFastResult },
      );
      expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([
        innerSubstringTitle,
      ]);
      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
      expect(result.selectorSkipped).toBeUndefined();
    });

    it.each([
      ['title', 'Git文档', '请解释 Legit文档 的格式'],
      ['keyword', 'git文档', '请解释 Legit文档 的格式'],
      ['title', '文档Git', '请解释 文档GitHub 的格式'],
      ['keyword', '文档git', '请解释 文档gitHub 的格式'],
    ])(
      // 【補足】CJK とラテン文字が混在する値（Git文档 等）で、ラテン文字側が別の単語の内部（Legit / GitHub）に
      // 一致するだけなら省略しないことを検証。
      'keeps the selector when a mixed-script %s %s matches inside a larger word',
      async (field, value, searchQuery) => {
        const innerSubstring = {
          ...exact,
          title: field === 'title' ? value : 'Build Notes',
          keywords: field === 'keyword' ? [value] : [],
          description: '',
          usageScenarios: [],
        };
        mockSnapshot([innerSubstring]);
        const onFastResult = vi.fn();

        const result = await resolveRelevantAutoMemoryPromptForQuery(
          '/tmp/project',
          searchQuery,
          { config, onFastResult },
        );

        expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([
          innerSubstring,
        ]);
        expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
        expect(result.selectorSkipped).toBeUndefined();
      },
    );

    // 【補足】2 件目の fast 候補が、プロンプトの文字数予算（長いパス・説明）のせいで描画から切り捨てられた場合、
    // 公開された fast 結果は 1 件だけでも「一意」とはみなさずセレクターを呼ぶことを検証。
    it('keeps the selector when the prompt budget trims a second fast candidate', async () => {
      const usageScenarios = [0, 1, 2].map((n) => String(n) + 'x'.repeat(63));
      const first = {
        ...exact,
        description: 'x'.repeat(512),
        usageScenarios,
      };
      const longPath = Array(18).fill('中'.repeat(30)).join('/') + '/b.md';
      const second = {
        ...docs[1]!,
        filePath: '/tmp/m/' + longPath,
        relativePath: longPath,
        filename: 'b.md',
        title: 'Ops notes',
        description: ('provider again ' + 'x'.repeat(512)).slice(0, 512),
        keywords: ['alpha', 'beta'],
        usageScenarios,
        body: 'unrelated',
      };
      mockSnapshot([first, second]);
      const onFastResult = vi.fn();

      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        query,
        { config, onFastResult },
      );

      expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([first]);
      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
      expect(result.selectorSkipped).toBeUndefined();
    });

    // 【補足】CJK に隣接した短いキーワード（请用ai给出…の ai）で一致した文書があっても、タイトル「AI」で
    // 競合する文書があれば一意ではないので省略せず、競合文書がセレクターの候補に含まれることを検証。
    it('keeps the selector when CJK-adjacent short keywords have a competing title', async () => {
      const hit = {
        ...memoryDoc(
          'a-usage.md',
          'reference',
          'Usage notes',
          '代码说明',
          'unrelated text',
        ),
        keywords: ['ai', 'coding'],
        mtimeMs: 1,
      };
      const competitor = {
        ...memoryDoc(
          'b-ai.md',
          'reference',
          'AI',
          'general guidance',
          'unrelated text',
        ),
        keywords: ['models', 'usage'],
        mtimeMs: 2,
      };
      mockSnapshot([hit, competitor]);
      const onFastResult = vi.fn();

      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        '请用ai给出代码说明',
        { config, onFastResult },
      );

      expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([hit]);
      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
      expect(
        vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mock.calls[0]?.[2],
      ).toContainEqual(competitor);
      expect(result.selectorSkipped).toBeUndefined();
    });

    // 【補足】語彙スコア 0 の競合文書（キーワード deploy が deployment の部分文字列）でも、一意性の判定では競合として数えることを検証。
    it('keeps the selector when a competing keyword match scores zero lexically', async () => {
      // B's only strong-match evidence is a keyword that is a proper substring
      // of a query token, so the whole-token scorer gives it 0 and it never
      // enters the lexical ranking — yet it is eligible and recent, so it sits
      // in the pool handed to the suppressed selector.
      // （B の強い一致の根拠は、問い合わせのトークンの真部分文字列であるキーワードだけなので、
      // トークン全体で採点するスコアラーは 0 点を付け、語彙の順位付けには入らない — それでも
      // 対象として有効でかつ新しいので、抑止されるはずのセレクターに渡す候補プールには入っている。）
      const unique = {
        ...memoryDoc(
          'a-runbook.md',
          'reference',
          'Deployment runbook',
          'release steps',
          'unrelated text',
        ),
        keywords: ['deployment'],
        mtimeMs: 1,
      };
      const zeroScoreCompetitor = {
        ...memoryDoc(
          'b-deploy.md',
          'reference',
          'Ops notes',
          'misc guidance',
          'unrelated text',
        ),
        keywords: ['deploy'],
        mtimeMs: 2,
      };
      mockSnapshot([unique, zeroScoreCompetitor]);
      const onFastResult = vi.fn();

      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        'Check the deployment runbook.',
        { config, onFastResult },
      );

      expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([unique]);
      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
      expect(
        vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mock
          .calls[0]?.[2] ?? [],
      ).toContainEqual(zeroScoreCompetitor);
      expect(result.selectorSkipped).toBeUndefined();
    });

    // 【補足】onFastResult コールバックが例外を投げた場合、ヒューリスティックへフォールバックし、selector_skipped は未設定であることを検証。
    it('leaves selector_skipped unset when the recall throws before the selector', async () => {
      // `onFastResult` throws inside the same try that wraps the selector, so
      // the recall reaches the heuristic fallback having made no skip decision.
      // A constant `true` for `selectorDecided` would stamp `false` here and
      // absorb pre-selector throws into the ablation's control series.
      // （`onFastResult` はセレクターを包むのと同じ try の中で例外を投げるので、リコールは省略判定を
      // しないままヒューリスティックのフォールバックに到達する。`selectorDecided` を定数 `true` に
      // すると、ここで `false` が記録され、セレクター前の例外がアブレーションの対照群に吸収されてしまう。）
      mockSnapshot([exact]);
      const onFastResult = vi.fn().mockImplementation(() => {
        throw new Error('fast delivery failed');
      });

      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        query,
        { config, onFastResult },
      );

      expect(selectRelevantAutoMemoryDocumentsByModel).not.toHaveBeenCalled();
      expect(result.strategy).toBe('heuristic');
      const event = vi.mocked(logMemoryRecall).mock.calls.at(-1)?.[1] as {
        selector_skipped?: boolean;
      };
      expect(event.selector_skipped).toBeUndefined();
    });

    // 【補足】強い一致の文書の本文が既に履歴にある場合は省略せず、セレクターが別の文書（docs[1]）を追加できることを検証。
    it('keeps the selector when the matching body is already present', async () => {
      mockSnapshot([exact, docs[1]!]);
      bodyPresentVersions.set('project:reference.md', exact.mtimeMs);
      vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([
        docs[1]!,
      ]);
      const onFastResult = vi.fn();
      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        query,
        { config, onFastResult },
      );
      expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([exact]);
      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
      expect(result.selectedDocs).toContainEqual(docs[1]!);
      expect(result.selectorSkipped).toBeUndefined();
    });

    // 【補足】強い一致が 2 件あれば一意ではないので省略しないことを検証。
    it('keeps the selector when two strong matches compete', async () => {
      const second = { ...docs[1]!, keywords: ['provider fallback'] };
      mockSnapshot([exact, second]);
      const onFastResult = vi.fn();

      await resolveRelevantAutoMemoryPromptForQuery('/tmp/project', query, {
        config,
        onFastResult,
      });

      expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toHaveLength(2);
      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
    });

    // 【補足】2 件目の強い一致が公開範囲（上位 5 件）の外にあっても、セレクター候補内にあれば一意ではないことを検証。
    it('keeps the selector when a second strong match sits below the published window', async () => {
      // Uniqueness has to be judged against the pool the suppressed selector
      // would have been handed, not just the published fast list. Doc B is a
      // title match ranked 7th lexically, so `fallbackDocs` (top
      // MAX_RELEVANT_DOCS) never contains it while `modelCandidates` does.
      // （一意性は、公開された fast のリストだけでなく、抑止されるはずのセレクターに渡される候補プールに
      // 対して判定しなければならない。文書 B はタイトル一致だが語彙順位は 7 位なので、`fallbackDocs`
      // （上位 MAX_RELEVANT_DOCS 件）には決して含まれないが、`modelCandidates` には含まれる。）
      const ranked = 'deploy timeout provider fallback';
      const strongTop = {
        ...memoryDoc(
          'a-deploy-timeout.md',
          'reference',
          'deploy timeout',
          'runbook alpha',
          'deploy timeout provider fallback',
        ),
        mtimeMs: 100,
      };
      // Each filler outscores B (one title token plus four body tokens) while
      // carrying exactly one query token in its metadata, so no filler is a
      // strong match and B stays below the published window.
      // （各フィラー文書は B より高得点（タイトルのトークン 1 つ + 本文のトークン 4 つ）だが、メタデータには
      // 問い合わせのトークンをちょうど 1 つしか持たないので、どのフィラーも強い一致にならず、B は公開範囲の
      // 下に留まる。）
      const fillers = [1, 2, 3, 4, 5].map((n) => ({
        ...memoryDoc(
          `filler-${n}.md`,
          'reference',
          `deploy notes ${n}`,
          'alpha group checklist',
          'deploy timeout provider fallback',
        ),
        mtimeMs: 90 - n,
      }));
      const strongBelowWindow = {
        ...memoryDoc(
          'b-provider-glossary.md',
          'reference',
          'provider',
          'glossary entry alpha',
          'unrelated alpha text',
        ),
        mtimeMs: 1,
      };
      mockSnapshot([strongTop, ...fillers, strongBelowWindow]);
      const onFastResult = vi.fn();

      const result = await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        ranked,
        { config, onFastResult },
      );

      expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([strongTop]);
      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
      // The suppressed selector would have seen B, so the recall was ambiguous.
      // （抑止されるはずのセレクターは B を見ていたはずなので、このリコールは曖昧だった。）
      expect(
        vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mock
          .calls[0]?.[2] ?? [],
      ).toContainEqual(strongBelowWindow);
      expect(result.selectorSkipped).toBeUndefined();
    });

    // 【補足】強い一致が無ければ当然セレクターを呼ぶことを検証。
    it('keeps the selector when nothing matches strongly', async () => {
      mockSnapshot(docs);

      await resolveRelevantAutoMemoryPromptForQuery(
        '/tmp/project',
        'unrelated weather',
        { config, onFastResult: vi.fn() },
      );

      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
    });

    // 【補足】legacy モードではフラグ有効でも省略しないことを検証。
    it('keeps the selector on the legacy path', async () => {
      vi.mocked(config.getMemoryRecallMode).mockReturnValue('legacy');
      vi.mocked(scanAllAutoMemoryTopicDocuments).mockResolvedValue([exact]);

      await resolveRelevantAutoMemoryPromptForQuery('/tmp/project', query, {
        config,
        onFastResult: vi.fn(),
      });

      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
    });

    // 【補足】onFastResult が渡されない（fast 結果を配信しない）呼び出しでは省略しないことを検証。
    it('keeps the selector when no fast result is delivered', async () => {
      mockSnapshot([exact]);

      await resolveRelevantAutoMemoryPromptForQuery('/tmp/project', query, {
        config,
      });

      expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
    });
  });

  // 【補足】テレメトリの selector_duration_ms に、選ばれた文書の再読込時間（100ms）を含めず、セレクター自体の
  // 時間（40ms）だけを記録することを検証。vi.useFakeTimers で時間を仮想化し、advanceTimersByTimeAsync で進める。
  it('does not include selected document rereads in selector duration', async () => {
    vi.useFakeTimers();
    mockSnapshot(docs);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockImplementation(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return [docs[0]!];
      },
    );
    vi.mocked(rereadAutoMemoryDocument).mockImplementation(async (doc) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return doc;
    });

    const promise = resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'latency dashboard',
      { config },
    );
    await vi.advanceTimersByTimeAsync(140);
    await promise;

    expect(vi.mocked(logMemoryRecall)).toHaveBeenLastCalledWith(
      config,
      expect.objectContaining({ selector_duration_ms: 40 }),
    );
    vi.useRealTimers();
  });

  // 【補足】選ばれた文書が再読込で消えた（null）場合は結果から除き、デバッグログで警告することを検証。
  it('warns when a selected document is unavailable or changes during reread', async () => {
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue(docs);
    vi.mocked(rereadAutoMemoryDocument).mockImplementation(async (doc) =>
      doc === docs[0] ? null : doc,
    );

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'project constraints',
      { config },
    );

    expect(result.selectedDocs).toEqual([docs[1]]);
    expect(debugLogger.warn).toHaveBeenCalledWith(
      'Selected memory dropped before injection (unavailable or changed during the read): project:reference.md',
    );
  });

  // 【補足】本文が古いだけで問い合わせと無関係な文書は、fast 結果に載せないことを検証（古さだけでは優先しない）。
  it('does not publish an unrelated stale memory in the fast result', async () => {
    const stale = {
      ...docs[0]!,
      title: 'Fork setup',
      description: 'Repository migration notes',
      keywords: [],
      usageScenarios: [],
      mtimeMs: 42,
    };
    mockSnapshot([stale]);
    bodyPresentVersions.set('project:reference.md', 41);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([]);
    const onFastResult = vi.fn();

    await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'Explain HTTP status 429.',
      { config, onFastResult },
    );

    expect(onFastResult.mock.calls[0]?.[0].selectedDocs).toEqual([]);
  });

  // 【補足】モデルに渡す候補は最大 200 件に制限しつつ、語彙一致の最上位（lexicalTarget）を先頭に置き、
  // 最近更新された 20 件（RECENT_MODEL_CANDIDATE_RESERVE）を語彙候補と交互に必ず含めることを検証。
  it('bounds model candidates while retaining lexical and recent documents', async () => {
    const lexicalDocs = Array.from({ length: 200 }, (_, index) => ({
      ...memoryDoc(
        `lexical-${String(index).padStart(3, '0')}.md`,
        'reference',
        `Overflow memory ${index}`,
        'Matching historical context',
        '',
      ),
      mtimeMs: 0,
    }));
    const recentDocs = Array.from({ length: 20 }, (_, index) => ({
      ...memoryDoc(
        `recent-${String(index).padStart(2, '0')}.md`,
        'reference',
        `General memory ${index}`,
        'Unrelated recent context',
        '',
      ),
      mtimeMs: 20 - index,
    }));
    const lexicalTarget = {
      ...memoryDoc(
        'overflow-target.md',
        'reference',
        'Overflow Zephyr Marker',
        'Unique semantic target',
        '',
      ),
      mtimeMs: 0,
    };
    mockSnapshot([...lexicalDocs, ...recentDocs, lexicalTarget]);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockImplementation(
      async (_config, _query, candidates) =>
        candidates.includes(lexicalTarget) ? [lexicalTarget] : [],
    );

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'find the overflow zephyr marker',
      { config },
    );

    const modelCandidates = vi.mocked(selectRelevantAutoMemoryDocumentsByModel)
      .mock.calls[0]![2];
    expect(modelCandidates).toHaveLength(200);
    expect(modelCandidates[0]).toBe(lexicalTarget);
    expect(modelCandidates.filter((doc) => recentDocs.includes(doc))).toEqual(
      recentDocs,
    );
    expect(modelCandidates[1]).toBe(recentDocs[0]);
    expect(result.selectedDocs).toEqual([lexicalTarget]);
  });

  // 【補足】語彙一致の候補が少ない場合、残り枠を新しい順の文書で埋めて 200 件にすることを検証。
  it('fills sparse lexical candidates to the model limit with recent docs', async () => {
    const lexicalDocs = Array.from({ length: 3 }, (_, index) =>
      memoryDoc(
        `lexical-${index}.md`,
        'reference',
        `Sparse target ${index}`,
        '',
        '',
      ),
    );
    const recentDocs = Array.from({ length: 250 }, (_, index) => ({
      ...memoryDoc(
        `recent-${String(index).padStart(3, '0')}.md`,
        'reference',
        `General memory ${index}`,
        '',
        '',
      ),
      mtimeMs: 250 - index,
    }));
    mockSnapshot([...lexicalDocs, ...recentDocs]);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([]);

    await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'find the sparse target',
      { config },
    );

    const modelCandidates = vi.mocked(selectRelevantAutoMemoryDocumentsByModel)
      .mock.calls[0]![2];
    expect(modelCandidates).toHaveLength(200);
    expect(modelCandidates.filter((doc) => lexicalDocs.includes(doc))).toEqual(
      lexicalDocs,
    );
    expect(modelCandidates).toContain(recentDocs[100]);
  });

  // 【補足】モデルセレクターが失敗したら決定的スコアリングの結果へフォールバック（strategy='heuristic'）することを検証。
  it('falls back to heuristic selection when model-driven selection fails', async () => {
    mockSnapshot(docs);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockRejectedValue(
      new Error('selector unavailable'),
    );

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'check the latency dashboard',
      { config },
    );

    expect(result.strategy).toBe('heuristic');
    expect(result.selectedDocs).toEqual([docs[0]]);
    // The selector ran and then failed: a genuine control sample, so the field
    // is reported as `false` rather than left off the series.
    // （セレクターは動いてから失敗した: これは正真正銘の対照サンプルなので、このフィールドは系列から
    // 外さずに `false` として報告する。）
    expect(vi.mocked(logMemoryRecall)).toHaveBeenLastCalledWith(
      config,
      expect.objectContaining({ selector_skipped: false }),
    );
  });

  // 【補足】legacy モードのフォールバックでも、提示済み（excludedFilePaths: Set でも可）の文書を除外することを検証。
  it('excludes already surfaced bodies before legacy heuristic fallback', async () => {
    vi.mocked(config.getMemoryRecallMode).mockReturnValue('legacy');
    mockSnapshot(docs);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockRejectedValue(
      new Error('selector unavailable'),
    );

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'check the latency dashboard',
      { config, excludedFilePaths: new Set([docs[0]!.filePath]) },
    );

    expect(result.strategy).toBe('none');
    expect(result.selectedDocs).not.toContain(docs[0]);
  });

  // 【補足】fast model 未設定でもモデル選択は有効（runSideQuery 側の既定モデルを使う）であることを検証。
  it('keeps model selection enabled when no fast model is configured', async () => {
    vi.mocked(config.getFastModel).mockReturnValue(undefined);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([
      docs[0],
    ]);

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'check the latency dashboard',
      { config },
    );

    expect(result.strategy).toBe('model');
    expect(result.selectedDocs).toEqual([docs[0]]);
    expect(selectRelevantAutoMemoryDocumentsByModel).toHaveBeenCalledOnce();
  });

  // 【補足】最近使ったツール（recentTools）のスキーマ・失敗記録らしい文書は、モデル候補からもフォールバック結果からも
  // 除外し、回避策や担当者情報のような運用知識は残すことを検証。
  it('keeps active tool schemas out of heuristic fallback', async () => {
    mockSnapshot(activeToolDocs);
    let modelCandidates: ScannedAutoMemoryDocument[] = [];
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockImplementation(
      async (_config, _query, candidates) => {
        modelCandidates = candidates;
        throw new Error('selector failed');
      },
    );

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'read the ATA article with article-list-query',
      { config, recentTools: ['mcp__ata__article-list-query'] },
    );

    expect(modelCandidates.map((doc) => doc.filePath)).not.toContain(
      '/tmp/ata-tool.md',
    );
    expect(modelCandidates.map((doc) => doc.filePath)).toContain(
      '/tmp/ata-gotcha.md',
    );
    expect(result.strategy).toBe('heuristic');
    expect(result.selectedDocs.map((doc) => doc.filePath)).not.toContain(
      '/tmp/ata-tool.md',
    );
    expect(result.selectedDocs.map((doc) => doc.filePath)).toContain(
      '/tmp/ata-gotcha.md',
    );
    expect(result.selectedDocs.map((doc) => doc.filePath)).toContain(
      '/tmp/ata-owner.md',
    );
  });

  // 【補足】ツール名がキーワード、「parameter schema」が利用シナリオにあるだけの文書も除外対象になることを検証。
  it('applies active tool filtering to keyword and scenario matches', async () => {
    const metadataToolDoc: ScannedAutoMemoryDocument = {
      ...docs[0]!,
      filePath: '/tmp/metadata-tool.md',
      relativePath: 'metadata-tool.md',
      title: 'Archived operational note',
      description: 'Generic historical details',
      keywords: ['article-list-query'],
      usageScenarios: ['checking parameter schema'],
      body: 'No active tool name or usage marker in the body.',
    };
    vi.mocked(scanAutoMemorySnapshot).mockResolvedValue({
      docs: [metadataToolDoc],
      sourceStatus: completeSourceStatus,
    });
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockRejectedValue(
      new Error('selector unavailable'),
    );

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'use article-list-query',
      { config, recentTools: ['mcp__ata__article-list-query'] },
    );

    expect(result.selectedDocs).toEqual([]);
  });

  // 【補足】limit に 99 を指定しても、結果は最大 5 件（MAX_RELEVANT_DOCS）に制限されることを検証。
  it('never returns more than five documents', async () => {
    vi.mocked(config.getFastModel).mockReturnValue(undefined);
    vi.mocked(scanAutoMemorySnapshot).mockResolvedValue({
      docs: Array.from({ length: 8 }, (_, index) => ({
        ...docs[1],
        filePath: `/tmp/project-${index}.md`,
        relativePath: `project-${index}.md`,
        filename: `project-${index}.md`,
        description: `Shared release context ${index}`,
        mtimeMs: index,
      })),
      sourceStatus: completeSourceStatus,
    });

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'shared release context',
      { config, limit: 99 },
    );

    expect(result.selectedDocs).toHaveLength(5);
  });

  // 【補足】プロンプトの文字数予算で一部が切り捨てられた場合、selectedDocs には実際に描画された文書だけが
  // 入り、切り捨て分は「另 N 条已选记忆未展示」（選ばれたメモリのうち N 件は未表示）とまとめて表示されることを検証。
  it('reports only the documents the focused prompt actually rendered', async () => {
    const capSizedDocs: ScannedAutoMemoryDocument[] = Array.from(
      { length: 5 },
      (_, index) => ({
        ...docs[1]!,
        filePath: `/tmp/cap-${index}.md`,
        relativePath: `cap-${index}.md`,
        filename: `cap-${index}.md`,
        title: `t${index}${'t'.repeat(253)}`,
        description: `d${index}${'d'.repeat(510)}`,
        keywords: Array.from(
          { length: 8 },
          (_, k) => `k${index}-${k}-${'k'.repeat(58)}`,
        ),
        usageScenarios: Array.from(
          { length: 3 },
          (_, k) => `s${index}-${k}-${'s'.repeat(57)}`,
        ),
        mtimeMs: index,
      }),
    );
    mockSnapshot(capSizedDocs);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue(
      capSizedDocs,
    );

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'shared release context',
      { config },
    );

    // The five cap-sized documents overflow the 6000-char focused budget, so
    // the render trims the tail; selectedDocs must not claim undelivered docs.
    // （上限サイズの 5 文書は 6000 文字の focused 予算をあふれるので、描画で末尾が切り捨てられる。
    // selectedDocs は、配信されなかった文書を含めてはならない。）
    expect(result.selectedDocs.length).toBeGreaterThan(0);
    expect(result.selectedDocs.length).toBeLessThan(capSizedDocs.length);
    for (const doc of result.selectedDocs) {
      expect(result.focusedPrompt).toContain(toAutoMemoryRef(doc));
    }
    expect(result.focusedPrompt).toContain('另 ');
    const renderedRefs = new Set(result.selectedDocs.map(toAutoMemoryRef));
    for (const doc of capSizedDocs) {
      if (!renderedRefs.has(toAutoMemoryRef(doc))) {
        expect(result.focusedPrompt).not.toContain(toAutoMemoryRef(doc));
      }
    }
  });
});
