// 【補足】このファイルの役割: TUI の `/memory` コマンドで開くメモリ管理パネルを、実際の CLI を
// 擬似端末上で操作して検証する受け入れテスト。4 つのグループ（A〜D）で次を確かめる:
//   A: 4 つのトグル（自動メモリ・自動ドリーム・自動スキル・スキル保存前確認）の切り替えが
//      ワークスペース設定に書き込まれ、起動中（hot）と再起動後（cold）の両方で正しく反映される
//   B: User / Project のコンテキストファイル（QWEN.md 相当）を外部エディタで開く操作
//   C: 管理対象（managed）の自動メモリフォルダを OS の opener（open / xdg-open）やエディタで開く操作
//   D: エディタが異常終了（終了コード 7）したときにエラーを表示し、パネルが使える状態を保つ
// 共通の安全性検査として、パネル操作は「モデルへリクエストを送らない」「許可したファイル以外を
// 一切変更しない」ことを毎回スナップショット比較で確認する（fixture() 内の guard()）。
// 外部プログラム（vim / open / xdg-open）は本物の代わりに、呼び出しを JSONL に記録するだけの
// 自前スクリプトを PATH の先頭に置いて差し替えている。
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { it } from 'vitest';
import { InteractiveSession } from './interactive-session.js';
import { startFakeOpenAIServer } from '../fake-openai-server.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { pickE2eRenderer, resolveE2eCliCommand } from '../renderer-matrix.js';
import {
  getAutoMemoryRoot,
  getAutoMemoryProjectStateDir,
  getUserAutoMemoryRoot,
  AUTO_MEMORY_INDEX_FILENAME,
} from '@qwen-code/qwen-code-core/memory/paths.js';

// 【補足】起動コマンドの決定。QWEN_MEMORY_COMMAND_JSON（{ bin, args } の JSON）があれば
// 任意のバイナリで実行でき（bin は絶対パス必須）、無ければ renderer-matrix.ts の選択に従って
// node または bun で dist/cli.js を起動する。profile は証跡ファイル名やテスト名に入れる識別子。
const root = path.resolve(import.meta.dirname, '../..');
const renderer = pickE2eRenderer();
const override = process.env['QWEN_MEMORY_COMMAND_JSON'];
const command = override
  ? (JSON.parse(override) as { bin: string; args: string[] })
  : {
      bin: resolveE2eCliCommand(renderer),
      args: [path.join(root, 'dist/cli.js')],
    };
assert(
  command && typeof command.bin === 'string' && Array.isArray(command.args),
);
assert(command.args.every((arg) => typeof arg === 'string'));
if (override) assert(path.isAbsolute(command.bin));
const profile = override
  ? `explicit-${renderer}`
  : `${command.bin}-${renderer}`;
// Every lane that collects `interactive/` reaches this module, and only the
// tui-parity legs export QWEN_TUI_ACCEPTANCE_OUT. Fall back to a repo-relative
// directory like the sibling suites do, so an unset variable is not a
// collection-time failure that reddens the whole lane.
//
// 日本語
// `interactive/` を収集するすべてのレーン（CI のテスト経路）がこのモジュールを読み込むが、
// QWEN_TUI_ACCEPTANCE_OUT を export するのは tui-parity 系のレーンだけである。兄弟スイートと同様に
// リポジトリ相対のディレクトリへフォールバックし、変数が未設定でもテスト収集時に失敗して
// レーン全体が赤くなる、ということがないようにする。
const outputRoot =
  process.env['QWEN_TUI_ACCEPTANCE_OUT'] ??
  path.join(root, '.qwen/e2e-tests/tui-memory-manager');
// 【補足】テスト用の定数:
//   - names: コンテキストファイル名の候補（settings の context.fileName に設定）。
//     names[0] がプロジェクト側、names[1] がユーザー側の既存ファイルとして使われる。
//   - editMarker: 偽エディタがファイル末尾に追記する目印。これが書かれていれば「エディタで開いた」証拠。
//   - toggleKeys / toggleLabels: 設定キーとパネル上の表示名の対応（同じ添字同士が対応する）。
//   - initialMemory: ワークスペース設定に書く memory 設定の初期値。
const names = ['OWNED-CONTEXT-A.md', 'OWNED-CONTEXT-B.md'];
const editMarker = '\nOWNED_MEMORY_EDITOR_PROOF\n';
const toggleKeys = [
  'autoSkillConfirm',
  'enableAutoSkill',
  'enableManagedAutoDream',
  'enableManagedAutoMemory',
] as const;
const toggleLabels = [
  'Confirm auto-skills before saving',
  'Auto-skill',
  'Auto-dream',
  'Auto-memory',
];
// 【補足】`(typeof toggleKeys)[number]` は配列要素の型（4 つのキー文字列のユニオン型）を取り出す書き方。
// `as const` で配列をリテラル型として固定しているので成立する。Record<K, V> は Java の Map<K, V> に近い型。
type MemoryValues = Record<(typeof toggleKeys)[number], boolean>;
const initialMemory: MemoryValues = {
  enableManagedAutoMemory: true,
  enableManagedAutoDream: false,
  enableAutoSkill: false,
  autoSkillConfirm: true,
};
// 【補足】偽の外部プログラムが 1 回呼ばれるごとに JSONL へ書き出す記録の型。
// kind はプログラム名（vim / open / xdg-open）、argv は渡された引数。
type ExecEvent = {
  kind: string;
  argv: string[];
  cwd: string;
  pid: number;
  ppid: number;
};

// 【補足】ディレクトリ配下のファイル・ディレクトリを再帰的に列挙し、相対パスごとに
// 種別・パーミッション・サイズ・SHA-256・内容（base64）を記録した一覧を返す。
// 2 時点の inventory を比較すれば「どのファイルが変わったか」を厳密に検出できる。
// excluded に入れたパスは変更が許可されたものとして記録から外す。シンボリックリンクがあると
// リンク先の変更を見落とすため、存在自体をエラーにしている。
function inventory(
  root: string,
  excluded = new Set<string>(),
): Record<string, unknown> {
  const rows: Record<string, unknown> = {};
  const visit = (file: string) => {
    const stat = fs.lstatSync(file);
    assert(!stat.isSymbolicLink(), 'owned fixture must contain no symlink');
    if (!excluded.has(file)) {
      const relative = path.relative(root, file) || '.';
      if (stat.isDirectory())
        rows[relative] = { type: 'dir', mode: stat.mode & 0o7777 };
      else {
        assert(stat.isFile());
        const bytes = fs.readFileSync(file);
        rows[relative] = {
          type: 'file',
          mode: stat.mode & 0o7777,
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          base64: bytes.toString('base64'),
        };
      }
    }
    if (stat.isDirectory())
      for (const name of fs.readdirSync(file).sort())
        visit(path.join(file, name));
  };
  if (fs.existsSync(root)) visit(root);
  return rows;
}
// 【補足】画面テキストから罫線で囲まれた箱（╭…╮ 〜 ╰…╯ または ┌…┐ 〜 └…┘）を探し、
// 「Memory という文字・4 つのトグル名・1. User / 2. Project の行（直後に memory 表記）」を全て含む
// 箱がちょうど 1 つだけあれば、その本文を返す（無い・複数ならば空文字列）。
// numberedLabel() は「N. ラベル」の行が 1 行だけあり、その行の続きか次の行に memory が出ているかを判定する。
// これで「メモリパネルが正しく描画されている」ことを画面上で確認する。
function memoryPanel(viewport: string): string {
  const lines = viewport.split('\n');
  const boxes: string[] = [];
  let start = -1;
  for (let index = 0; index < lines.length; index++) {
    if (/^\s*[╭┌]─{4,}.*[╮┐]\s*$/.test(lines[index])) start = index;
    if (start >= 0 && /^\s*[╰└]─{4,}.*[╯┘]\s*$/.test(lines[index])) {
      const body = lines.slice(start, index + 1).join('\n');
      const numberedLabel = (number: number, label: string) => {
        const rowPattern = new RegExp(
          `^\\s*│\\s*(?:›\\s*)?${number}\\.\\s+${label}\\b(.*)$`,
        );
        const rows = lines.slice(start, index + 1).flatMap((line, row) => {
          const match = rowPattern.exec(line);
          return match ? [{ row: start + row, suffix: match[1] }] : [];
        });
        if (rows.length !== 1) return false;
        const row = rows[0];
        return (
          /^\s+memory(?:\s|│)/.test(row.suffix) ||
          /^\s*│\s*memory(?:\s|│)/.test(lines[row.row + 1] ?? '')
        );
      };
      if (
        body.includes('Memory') &&
        toggleLabels.every((label) => body.includes(label)) &&
        numberedLabel(1, 'User') &&
        numberedLabel(2, 'Project')
      )
        boxes.push(body);
      start = -1;
    }
  }
  return boxes.length === 1 ? boxes[0] : '';
}
// 【補足】画面から入力欄（composer）を探す。横罫線（─ が 8 個以上）に挟まれた 1 行で "> " から
// 始まる領域がちょうど 1 つあれば、その入力内容を返す。パネルが閉じて通常の入力状態に
// 戻ったかどうかの判定に使う。
function composerRegion(viewport: string): string | null {
  const lines = viewport.split('\n');
  const borders = lines.flatMap((line, index) =>
    /^\s*─{8,}/.test(line) ? [index] : [],
  );
  const regions: string[] = [];
  for (let index = 0; index + 1 < borders.length; index++) {
    const body = lines.slice(borders[index] + 1, borders[index + 1]);
    if (body.length === 1 && /^\s*> /.test(body[0]))
      regions.push(body[0].replace(/^\s*> /, '').trimEnd());
  }
  return regions.length === 1 ? regions[0] : null;
}

// 【補足】各テストグループ共通のセットアップ・後始末・証跡保存を担う関数。
// 処理の流れ:
//   1. 出力ディレクトリ配下に home / runtime / tmp / workspace / bin / memory-base を作る
//   2. ユーザー設定・ワークスペース設定・システム設定・信頼済みフォルダを書き込み、
//      変更されてはいけない設定ファイル（fixed）の内容を控えておく
//   3. core の memory/paths.js の関数で自動メモリの保存先パスを求める
//   4. 偽の vim / open / xdg-open を bin に置く
//   5. run(c) を呼び、テスト本体に操作用ヘルパー群（c）を渡す
//   6. 成否にかかわらずセッション終了・証跡（画面、入力、スナップショット、結果）の保存を行う
// run の引数 context の各関数の意味は下の実装を参照（launch=CLI 起動、open=/memory を開く、
// press=キー入力、panel/composer=画面状態を待つ、guard=意図しない変更が無いか検査、など）。
async function fixture(
  group: string,
  memory: MemoryValues,
  run: (context: {
    workspace: string;
    home: string;
    memoryBase: string;
    userMemory: string;
    projectMemory: string;
    stateRoot: string;
    workspaceSettings: string;
    legacyUser: string;
    legacyProject: string;
    editorLog: string;
    json: (file: string) => Record<string, unknown>;
    launch: () => Promise<void>;
    quit: () => Promise<void>;
    open: (label: string) => Promise<void>;
    press: (value: string) => Promise<void>;
    panel: (label: string, check: (body: string) => boolean) => Promise<void>;
    composer: (label: string) => Promise<void>;
    events: () => ExecEvent[];
    waitEvents: (count: number) => Promise<void>;
    guard: (label: string, allowed?: string[]) => void;
    save: (name: string, value: unknown) => void;
  }) => Promise<void>,
) {
  assert(
    process.platform !== 'win32',
    'SETUP_NQ: owned editor/opener executable fixture not yet validated on Windows',
  );
  fs.mkdirSync(outputRoot, { recursive: true });
  const output = fs.realpathSync(
    fs.mkdtempSync(path.join(outputRoot, `memory-${group}-`)),
  );
  const home = path.join(output, 'home'),
    runtime = path.join(output, 'runtime'),
    tmp = path.join(output, 'tmp');
  const workspace = path.join(output, 'workspace'),
    bin = path.join(output, 'bin'),
    memoryBase = path.join(output, 'memory-base');
  for (const dir of [home, runtime, tmp, workspace, bin, memoryBase])
    fs.mkdirSync(dir);
  fs.mkdirSync(path.join(workspace, '.qwen'));
  const save = (name: string, value: unknown) =>
    fs.writeFileSync(
      path.join(output, name),
      JSON.stringify(value, null, 2) + '\n',
    );
  const writeJSON = (file: string, value: unknown) =>
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
  const json = (file: string) =>
    JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  const userSettings = path.join(home, 'settings.json'),
    workspaceSettings = path.join(workspace, '.qwen/settings.json');
  const system = path.join(output, 'system.json'),
    defaults = path.join(output, 'defaults.json'),
    trust = path.join(output, 'trustedFolders.json');
  writeJSON(userSettings, {
    $version: 4,
    general: { preferredEditor: 'vim' },
    context: { fileName: names },
    security: {
      folderTrust: { enabled: true },
      auth: { selectedType: 'openai' },
    },
  });
  writeJSON(workspaceSettings, {
    $version: 4,
    ui: { hideTips: true },
    memory: { ...E2E_MEMORY_SETTINGS_DEFAULTS, ...memory },
  });
  writeJSON(system, { $version: 4 });
  writeJSON(defaults, { $version: 4 });
  writeJSON(trust, { [workspace]: 'TRUST_FOLDER' });
  // 【補足】fixed: テスト中に一切変わってはいけないファイルとその元の内容（base64）。
  // ワークスペース設定はトグル操作で変わり得るので含めない。
  const fixed = [userSettings, system, defaults, trust].map((file) => ({
    file,
    raw: fs.readFileSync(file, 'base64'),
  }));
  const legacyUser = path.join(home, names[1]),
    legacyProject = path.join(workspace, names[0]);
  fs.writeFileSync(legacyUser, 'USER_CONTEXT_BEFORE\n');
  fs.writeFileSync(
    path.join(workspace, 'unrelated.txt'),
    'WORKSPACE_READ_ONLY\n',
  );
  // 【補足】core の getUserAutoMemoryRoot() などは環境変数からメモリ保存先を決めるため、
  // テストプロセス自身の process.env を一時的に書き換えて CLI と同じパスを計算させ、
  // finally で元の値に必ず戻す（他のテストへの影響を防ぐ）。
  const oldMemoryEnv = Object.fromEntries(
    [
      'QWEN_CODE_MEMORY_BASE_DIR',
      'QWEN_CODE_MEMORY_LOCAL',
      'QWEN_CODE_MEMORY_PROJECT_SCOPE',
    ].map((key) => [key, process.env[key]]),
  );
  process.env['QWEN_CODE_MEMORY_BASE_DIR'] = memoryBase;
  delete process.env['QWEN_CODE_MEMORY_LOCAL'];
  delete process.env['QWEN_CODE_MEMORY_PROJECT_SCOPE'];
  let userMemory: string, projectMemory: string, stateRoot: string;
  try {
    userMemory = getUserAutoMemoryRoot();
    projectMemory = getAutoMemoryRoot(workspace);
    stateRoot = getAutoMemoryProjectStateDir(workspace);
  } finally {
    for (const [key, value] of Object.entries(oldMemoryEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  // 【補足】プロジェクトのメモリフォルダに既存ファイルを置き、ドリーム（メモリ整理）の
  // メタデータに過去日時を入れておく。パネル表示（C グループ）の検証材料と、
  // 「既存のメモリが勝手に変更されない」ことの検査対象になる。
  fs.mkdirSync(projectMemory, { recursive: true });
  fs.writeFileSync(
    path.join(projectMemory, 'owned-memory.txt'),
    'MANAGED_READ_ONLY\n',
  );
  fs.mkdirSync(stateRoot, { recursive: true });
  writeJSON(path.join(stateRoot, 'meta.json'), {
    version: 1,
    createdAt: '2020-01-01T00:00:00.000Z',
    updatedAt: '2020-01-01T00:00:00.000Z',
    lastDreamAt: '2020-01-01T00:00:00.000Z',
  });
  const editorLog = path.join(output, 'external-events.jsonl');
  const allowedTargets = [
    legacyUser,
    legacyProject,
    path.join(userMemory, AUTO_MEMORY_INDEX_FILENAME),
    path.join(projectMemory, AUTO_MEMORY_INDEX_FILENAME),
  ];
  // 【補足】偽の外部プログラムの中身（Node.js スクリプト）。どの名前で呼ばれても:
  //   1. 呼ばれた名前・引数・cwd・pid を QWEN_OWNED_MEMORY_EXEC_LOG に追記する
  //   2. 引数が 1 個で、かつ許可されたパス（QWEN_OWNED_MEMORY_ALLOWED_TARGETS）でなければ終了コード 91
  //   3. vim として呼ばれた場合、QWEN_OWNED_MEMORY_EDITOR_FAILURE=1 なら終了コード 7（D グループ用）、
  //      そうでなければ対象ファイルに editMarker を追記する
  //   4. それ以外は正常終了
  // 先頭の `#!${process.execPath}` で、テストを実行中の node でこのスクリプトを動かす。
  const externalScript = `#!${process.execPath}\nconst fs=require('node:fs'),path=require('node:path');const kind=path.basename(process.argv[1]);const args=process.argv.slice(2);fs.appendFileSync(process.env.QWEN_OWNED_MEMORY_EXEC_LOG,JSON.stringify({kind,argv:args,cwd:process.cwd(),pid:process.pid,ppid:process.ppid})+'\\n');if(args.length!==1||!JSON.parse(process.env.QWEN_OWNED_MEMORY_ALLOWED_TARGETS).includes(args[0]))process.exit(91);if(kind==='vim'){if(process.env.QWEN_OWNED_MEMORY_EDITOR_FAILURE==='1')process.exit(7);fs.appendFileSync(args[0],${JSON.stringify(editMarker)});}process.exit(0);\n`;
  // The fixtures use CommonJS `require`; the output root can live inside the
  // repository's ESM package scope, so pin the bin directory's module type.
  // 偽プログラムは CommonJS の `require` を使う。出力ルートはリポジトリの ESM パッケージの
  // 範囲内（"type": "module" が効く場所）に置かれ得るため、bin ディレクトリのモジュール種別を
  // package.json で CommonJS に固定する。
  fs.writeFileSync(path.join(bin, 'package.json'), '{"type":"commonjs"}\n');
  for (const name of ['vim', 'open', 'xdg-open'])
    fs.writeFileSync(path.join(bin, name), externalScript, { mode: 0o700 });
  const events = (): ExecEvent[] =>
    fs.existsSync(editorLog)
      ? fs
          .readFileSync(editorLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as ExecEvent)
      : [];
  // 【補足】現時点のファイル状態のスナップショット: ワークスペース全体、メモリ保存先全体、
  // ホームのコンテキストファイル（names）の内容。許可済みファイルは内容の代わりに
  // 'AUTHORIZED_TARGET' と記録し、比較対象から外す。
  const snapshot = (allowed = new Set<string>()) => ({
    workspace: inventory(workspace, allowed),
    corpus: inventory(memoryBase, allowed),
    userContext: Object.fromEntries(
      names.map((name) => {
        const file = path.join(home, name);
        return [
          name,
          allowed.has(file)
            ? 'AUTHORIZED_TARGET'
            : fs.existsSync(file)
              ? fs.readFileSync(file, 'base64')
              : null,
        ];
      }),
    ),
  });
  let baseline: ReturnType<typeof snapshot> | undefined;
  const phases: Array<Record<string, unknown>> = [];
  const frames: Record<string, string> = {},
    panels: Record<string, string> = {};
  const inputs: Array<{ session: number; value: string }> = [],
    exits: Array<{ beforeCleanup: unknown; afterCleanup: unknown }> = [];
  const cleanupErrors: string[] = [];
  // 【補足】メモリパネルの操作ではモデルへ一切リクエストが飛ばないはずなので、フェイクモデルには
  // 「来たらおかしい」応答を返させ、zero() でリクエスト数が 0 であることを随所で確認する。
  const server = await startFakeOpenAIServer(() => ({
    content: 'UNEXPECTED_MEMORY_MODEL_REQUEST',
  }));
  let session: InteractiveSession | undefined,
    number = 0,
    failure: unknown;
  const zero = () =>
    assert.equal(
      server.requests.length,
      0,
      'memory UI must not submit a model request',
    );
  // 【補足】guard(label, allowed): 安全性検査の本体。
  //   1. モデルへのリクエストが 0 件であること
  //   2. fixed のファイルが一切変わっていないこと
  //   3. 起動直後の baseline と現在のスナップショットを比べ、allowed に挙げたファイル以外に
  //      差分が無いこと（allowed のファイルは expected からも除いてから deepEqual で比較する）
  // 検査に通った時点の状態は phases に記録し、証跡として保存する。
  const guard = (label: string, allowed: string[] = []) => {
    zero();
    for (const row of fixed)
      assert.equal(fs.readFileSync(row.file, 'base64'), row.raw);
    assert(baseline);
    const current = snapshot(new Set(allowed));
    const expected = structuredClone(baseline);
    for (const file of allowed) {
      const relativeWorkspace = path.relative(workspace, file),
        relativeCorpus = path.relative(memoryBase, file);
      if (
        relativeWorkspace &&
        !relativeWorkspace.startsWith('..') &&
        !path.isAbsolute(relativeWorkspace)
      )
        delete expected.workspace[relativeWorkspace];
      if (
        relativeCorpus &&
        !relativeCorpus.startsWith('..') &&
        !path.isAbsolute(relativeCorpus)
      )
        delete expected.corpus[relativeCorpus];
      if (path.dirname(file) === home && names.includes(path.basename(file)))
        expected.userContext[path.basename(file)] = 'AUTHORIZED_TARGET';
    }
    assert.deepEqual(current, expected, label);
    phases.push({
      label,
      allowed,
      snapshot: snapshot(),
      workspaceSettings: json(workspaceSettings),
    });
  };
  // 【補足】条件が真になるまで 100ms 間隔で最大 12 秒待つ（wait.ts の createUntil とは別の独自実装）。
  const until = async (
    check: () => Promise<boolean> | boolean,
    label: string,
  ) => {
    const deadline = performance.now() + 12000;
    while (!(await check())) {
      assert(performance.now() < deadline, label);
      await new Promise((done) => setTimeout(done, 100));
    }
  };
  const panel = (label: string, check: (body: string) => boolean) =>
    until(async () => {
      const frame = await session!.viewport();
      frames[label] = frame;
      zero();
      const body = memoryPanel(frame);
      panels[label] = body;
      return body !== '' && check(body);
    }, label);
  const composer = (label: string) =>
    until(async () => {
      const frame = await session!.viewport();
      frames[label] = frame;
      zero();
      return (
        composerRegion(frame)?.trimStart().startsWith('Type your message') ===
        true
      );
    }, label);
  const press = async (value: string) => {
    await session!.idle(150, 500);
    inputs.push({ session: number, value });
    session!.pressKey(value);
    await session!.idle(150, 500);
    zero();
  };
  const type = async (value: string) => {
    await session!.idle(150, 500);
    for (const point of value) {
      inputs.push({ session: number, value: point });
      session!.pressKey(point);
      await new Promise((done) => setTimeout(done, 8));
    }
    await session!.idle(150, 500);
    zero();
  };
  const waitEvents = (count: number) =>
    until(
      () => events().length === count,
      'actual owned external executable invocation',
    );
  const open = async (label: string) => {
    await type('/memory');
    await press('\r');
    await panel(label, () => true);
  };
  // 【補足】launch(): CLI を起動して入力欄が表示されるまで待つ。PATH の先頭に bin を置いて偽の
  // vim / open / xdg-open が優先して呼ばれるようにし、TMPDIR 等もテスト用ディレクトリに向ける。
  // 最初の起動直後の状態を baseline として記録する（以降の guard の比較基準）。
  // D グループのときだけ偽エディタを失敗させる環境変数を立てる。
  const launch = async () => {
    number++;
    save(`before-launch-${number}.json`, {
      snapshot: snapshot(),
      workspaceSettings: json(workspaceSettings),
    });
    session = await InteractiveSession.start({
      command: {
        bin: command.bin,
        args: [
          ...command.args,
          '--auth-type',
          'openai',
          '--openai-api-key',
          'fixture',
          '--openai-base-url',
          server.baseUrl,
          '--model',
          'qwen-vl-baseline',
          '--approval-mode',
          'default',
        ],
      },
      cwd: workspace,
      cols: 120,
      rows: 40,
      inheritEnv: false,
      env: {
        PATH: bin + ':' + process.env['PATH'],
        HOME: home,
        USERPROFILE: home,
        QWEN_HOME: home,
        QWEN_RUNTIME_DIR: runtime,
        TMPDIR: tmp,
        TMP: tmp,
        TEMP: tmp,
        QWEN_CODE_MEMORY_BASE_DIR: memoryBase,
        QWEN_CODE_TRUSTED_FOLDERS_PATH: trust,
        QWEN_CODE_SYSTEM_SETTINGS_PATH: system,
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: defaults,
        QWEN_OWNED_MEMORY_EXEC_LOG: editorLog,
        QWEN_OWNED_MEMORY_ALLOWED_TARGETS: JSON.stringify([
          ...allowedTargets,
          userMemory,
          projectMemory,
        ]),
        QWEN_OWNED_MEMORY_EDITOR_FAILURE: group === 'D' ? '1' : '0',
        TERM: 'xterm-256color',
        LANG: 'en_US.UTF-8',
        QWEN_CODE_LANG: 'en',
        QWEN_SANDBOX: 'false',
        QWEN_CODE_DISABLE_CRON: '1',
        QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
        QWEN_CODE_MODELS_DEV_REFRESH: 'off',
        QWEN_CODE_FORCE_FILE_STORAGE: 'true',
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1',
      },
      onStartupFailure: (raw) =>
        fs.writeFileSync(path.join(output, `startup-${number}.ansi`), raw),
    });
    await composer(`ready-${number}`);
    if (!baseline) baseline = snapshot();
    save(`after-launch-${number}.json`, {
      snapshot: snapshot(),
      workspaceSettings: json(workspaceSettings),
    });
    zero();
    for (const row of fixed)
      assert.equal(fs.readFileSync(row.file, 'base64'), row.raw);
  };
  // 【補足】quit(): /quit で CLI を正常終了させ、終了コード 0・シグナル無しであることを確認する。
  const quit = async () => {
    await type('/quit');
    await press('\r');
    await until(
      () => session!.exitResult() !== undefined,
      'public natural quit',
    );
    assert.equal(session!.exitResult()!.exitCode, 0);
    assert.equal(session!.exitResult()!.signal ?? 0, 0);
    const beforeCleanup = session!.exitResult();
    fs.writeFileSync(
      path.join(output, `terminal-${number}.ansi`),
      session!.output(),
    );
    await session!.close();
    exits.push({ beforeCleanup, afterCleanup: session!.exitResult() });
    session = undefined;
    zero();
  };
  try {
    save('LAUNCH.json', {
      group,
      profile,
      command,
      workspace,
      home,
      memoryBase,
      userMemory,
      projectMemory,
      stateRoot,
      allowedTargets,
      budgets: { conditionSeconds: 12, testSeconds: 120, retry: 0 },
      coverage:
        'Full public group; owner replacement and actual writer failure require separately scoped source/component evidence.',
    });
    await run({
      workspace,
      home,
      memoryBase,
      userMemory,
      projectMemory,
      stateRoot,
      workspaceSettings,
      legacyUser,
      legacyProject,
      editorLog,
      json,
      launch,
      quit,
      open,
      press,
      panel,
      composer,
      events,
      waitEvents,
      guard,
      save,
    });
  } catch (error) {
    failure = error;
  } finally {
    // 【補足】後始末と証跡保存。失敗してもセッションが残っていれば画面と出力を保存して閉じ、
    // ランタイムディレクトリの複製や各種記録を JSON で書き出す。RESULT.json の result は
    // テスト失敗なら FAIL、テストは通ったが後始末で失敗したら EVIDENCE_ERROR、それ以外 PASS。
    if (session) {
      const beforeCleanup = session.exitResult() ?? null;
      try {
        frames.failure = await session.viewport();
        fs.writeFileSync(
          path.join(output, `terminal-${number}-before-cleanup.ansi`),
          session.output(),
        );
      } catch (error) {
        cleanupErrors.push('capture: ' + String(error));
      }
      try {
        await session.close();
      } catch (error) {
        cleanupErrors.push('close: ' + String(error));
      }
      exits.push({ beforeCleanup, afterCleanup: session.exitResult() ?? null });
    }
    try {
      fs.cpSync(runtime, path.join(output, 'raw-runtime'), { recursive: true });
      save('final-stores.json', {
        snapshot: snapshot(),
        workspaceSettings: json(workspaceSettings),
      });
    } catch (error) {
      cleanupErrors.push('raw stores: ' + String(error));
    }
    try {
      await server.close();
      zero();
    } catch (error) {
      cleanupErrors.push('server/late model: ' + String(error));
    }
    save('frames.json', frames);
    save('panels.json', panels);
    save('inputs.json', inputs);
    save('exits.json', exits);
    save('phases.json', phases);
    save('requests.json', server.requests);
    save('external-events.json', events());
    save('RESULT.json', {
      result: failure
        ? 'FAIL'
        : cleanupErrors.length
          ? 'EVIDENCE_ERROR'
          : 'PASS',
      group,
      profile,
      command,
      firstError:
        failure instanceof Error
          ? (failure.stack ?? failure.message)
          : failure
            ? String(failure)
            : null,
      cleanupErrors,
      exits,
      modelHTTP: server.requests.length,
      limits: [
        'External executables are real owned fixtures, not real desktop GUI acceptance.',
        'Owner/ABA and actual settings-writer failures are not injected through private APIs in this public case.',
        'No prior/global/partial group pass is full candidate migration acceptance.',
      ],
    });
  }
  if (failure) throw failure;
  assert.deepEqual(cleanupErrors, []);
}

// 【補足】グループ A: 4 つのトグルの切り替えと永続化。
//   1. パネルを開いて Esc で閉じても設定ファイルがバイト単位で変わらないこと
//   2. hot（同じプロセス内）と cold（再起動後）の 2 ラウンドで、各トグルを ↑（\x1b[A）で選んで
//      Enter で反転し、画面表示とワークスペース設定の両方が期待どおりになること
//   3. 閉じて開き直した時に古い設定ではなく最新の値が表示されること
//   4. 2 ラウンドで各トグルを 2 回反転したので、最後は元の設定と一致すること
//   5. 外部プログラムが一度も呼ばれないこと
it(
  `Memory A: all four toggles including confirmation, hot/cold Workspace persistence (${profile})`,
  { timeout: 120000, retry: 0 },
  async () => {
    await fixture('A', initialMemory, async (c) => {
      await c.launch();
      const original = c.json(c.workspaceSettings);
      const beforeBytes = fs.readFileSync(c.workspaceSettings);
      await c.open('A-cancel-open');
      await c.press('\x1b');
      await c.composer('A-cancelled');
      assert.deepEqual(fs.readFileSync(c.workspaceSettings), beforeBytes);
      c.guard('A-no-write-cancel');
      let expected = structuredClone(original);
      for (const round of ['hot', 'cold'] as const) {
        await c.open(`A-${round}-open`);
        const expectedMemory = expected['memory'] as Record<string, boolean>;
        await c.panel(`A-${round}-initial-values`, (body) =>
          toggleKeys.every((key, index) =>
            body.includes(
              `${toggleLabels[index]}: ${expectedMemory[key] ? 'on' : 'off'}`,
            ),
          ),
        );
        for (let index = 0; index < toggleKeys.length; index++) {
          await c.press('\x1b[A');
          await c.press('\r');
          const key = toggleKeys[index];
          expected = {
            ...expected,
            memory: {
              ...(expected['memory'] as Record<string, boolean>),
              [key]: !(expected['memory'] as Record<string, boolean>)[key],
            },
          };
          const value = (expected['memory'] as Record<string, boolean>)[key];
          await c.panel(`A-${round}-${key}`, (body) =>
            body.includes(`${toggleLabels[index]}: ${value ? 'on' : 'off'}`),
          );
          assert.deepEqual(c.json(c.workspaceSettings), expected);
          c.guard(`A-${round}-${key}`, [c.workspaceSettings]);
        }
        await c.press('\x1b');
        await c.composer(`A-${round}-closed`);
        await c.open(`A-${round}-reopened`);
        await c.panel(`A-${round}-merged-not-stale-config`, (body) =>
          toggleKeys.every((key, index) =>
            body.includes(
              `${toggleLabels[index]}: ${(expected['memory'] as Record<string, boolean>)[key] ? 'on' : 'off'}`,
            ),
          ),
        );
        await c.press('\x1b');
        await c.composer(`A-${round}-before-quit`);
        await c.quit();
        c.guard(`A-${round}-after-quit`, [c.workspaceSettings]);
        if (round === 'hot') await c.launch();
      }
      assert.deepEqual(c.json(c.workspaceSettings), original);
      assert.equal(c.events().length, 0);
    });
  },
);

// 【補足】グループ B: 自動メモリ無効時、パネルの User / Project 項目はコンテキストファイルを
// 外部エディタ（設定の preferredEditor = vim）で開く。
//   1. 1 項目目（User）で Enter → 既存のユーザーコンテキストファイルを vim で開き、追記される
//   2. ↓（\x1b[B）で Project を選んで Enter → まだ無いプロジェクト側ファイルが新規作成されて開かれる
//   3. 各段階で、変更されたのが対象ファイルだけであることを guard で確認する
it(
  `Memory B: actual preferred User context and newly created Project file editor actions (${profile})`,
  { timeout: 120000, retry: 0 },
  async () => {
    await fixture(
      'B',
      { ...initialMemory, enableManagedAutoMemory: false },
      async (c) => {
        await c.launch();
        assert(!fs.existsSync(c.legacyProject));
        assert(!fs.existsSync(path.join(c.home, names[0])));
        await c.open('B-user-target');
        await c.press('\r');
        await c.composer('B-user-editor-return');
        assert.deepEqual(
          c.events().map((event) => ({ kind: event.kind, argv: event.argv })),
          [{ kind: 'vim', argv: [c.legacyUser] }],
        );
        assert.equal(
          fs.readFileSync(c.legacyUser, 'utf8'),
          'USER_CONTEXT_BEFORE\n' + editMarker,
        );
        assert(!fs.existsSync(c.legacyProject));
        c.guard('B-user-only-change', [c.legacyUser]);
        await c.open('B-project-target');
        await c.press('\x1b[B');
        await c.press('\r');
        await c.composer('B-project-editor-return');
        assert.deepEqual(
          c.events().map((event) => ({ kind: event.kind, argv: event.argv })),
          [
            { kind: 'vim', argv: [c.legacyUser] },
            { kind: 'vim', argv: [c.legacyProject] },
          ],
        );
        assert.equal(fs.readFileSync(c.legacyProject, 'utf8'), editMarker);
        assert(!fs.existsSync(path.join(c.home, names[0])));
        c.guard('B-exact-file-effects', [c.legacyUser, c.legacyProject]);
        await c.quit();
        c.guard('B-final', [c.legacyUser, c.legacyProject]);
      },
    );
  },
);

// 【補足】グループ C: 自動メモリ有効時、パネルの User / Project 項目は管理対象のメモリフォルダを開く。
//   - macOS / Windows（desktop）: OS の opener（open）でフォルダ自体を開く
//   - それ以外（Linux 等のヘッドレス想定）: フォルダ内のインデックスファイルをエディタで開く
// あわせて、パネルにドリームのメタデータ（Auto-dream: off、/dream to run 等）が表示され、
// メタデータに日時があるので「never」表示にならないことを確認する。
// 2 項目目は数字キー '2' で直接選択している。
it(
  `Memory C: actual managed User/Project roots, dream metadata and platform opener/headless index (${profile})`,
  { timeout: 120000, retry: 0 },
  async () => {
    await fixture('C', initialMemory, async (c) => {
      await c.launch();
      const userExisted = fs.existsSync(c.userMemory);
      const userIndex = path.join(c.userMemory, AUTO_MEMORY_INDEX_FILENAME),
        projectIndex = path.join(c.projectMemory, AUTO_MEMORY_INDEX_FILENAME);
      const desktop =
        process.platform === 'darwin' || process.platform === 'win32';
      await c.open('C-managed-user');
      await c.panel(
        'C-metadata-and-folder-kind',
        (body) =>
          !body.includes(names[0]) &&
          body.includes('Auto-dream: off') &&
          body.includes('/dream to run') &&
          !body.includes('· never ·'),
      );
      await c.press('\r');
      await c.composer('C-user-open-return');
      await c.waitEvents(1);
      const userAllowed = [
        ...(userExisted ? [] : [c.userMemory]),
        ...(desktop ? [] : [userIndex]),
      ];
      c.guard('C-user-only-effect', userAllowed);
      await c.open('C-managed-project');
      await c.press('2');
      await c.composer('C-project-open-return');
      await c.waitEvents(2);
      const expected = desktop
        ? [
            { kind: 'open', argv: [c.userMemory] },
            { kind: 'open', argv: [c.projectMemory] },
          ]
        : [
            { kind: 'vim', argv: [userIndex] },
            { kind: 'vim', argv: [projectIndex] },
          ];
      assert.deepEqual(
        c.events().map((event) => ({ kind: event.kind, argv: event.argv })),
        expected,
      );
      assert(fs.statSync(c.userMemory).isDirectory());
      assert(fs.statSync(c.projectMemory).isDirectory());
      if (!desktop) {
        assert.equal(fs.readFileSync(userIndex, 'utf8'), editMarker);
        assert.equal(fs.readFileSync(projectIndex, 'utf8'), editMarker);
      }
      c.guard('C-exact-managed-effects', [
        ...userAllowed,
        ...(desktop ? [] : [projectIndex]),
      ]);
      await c.quit();
      c.guard('C-final', [...userAllowed, ...(desktop ? [] : [projectIndex])]);
    });
  },
);

// 【補足】グループ D: エディタが終了コード 7 で失敗した場合、パネルに
// 'Editor exited with status 7' を表示し続け、ファイルは変更されず、Esc で通常の入力欄へ戻れること。
// テスト名の「without claiming rollback」は、失敗時に巻き戻しを行ったとは表示しないという意味【推測】。
it(
  `Memory D: actual editor exit7 retains error and usable panel without claiming rollback (${profile})`,
  { timeout: 120000, retry: 0 },
  async () => {
    await fixture(
      'D',
      { ...initialMemory, enableManagedAutoMemory: false },
      async (c) => {
        await c.launch();
        await c.open('D-before-editor-failure');
        await c.press('\r');
        await c.panel('D-visible-editor-error', (body) =>
          body.includes('Editor exited with status 7'),
        );
        assert.deepEqual(
          c.events().map((event) => ({ kind: event.kind, argv: event.argv })),
          [{ kind: 'vim', argv: [c.legacyUser] }],
        );
        assert.equal(
          fs.readFileSync(c.legacyUser, 'utf8'),
          'USER_CONTEXT_BEFORE\n',
        );
        c.guard('D-failed-editor-no-write');
        await c.press('\x1b');
        await c.composer('D-error-cancelled');
        await c.quit();
        c.guard('D-final');
      },
    );
  },
);
