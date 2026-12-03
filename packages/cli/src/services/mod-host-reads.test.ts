/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { LoadedSettings, SettingsFile } from '../config/settings.js';
import { modHostReads } from './mod-host-reads.js';

// 【補足】このファイルの役割: modHostReads（./mod-host-reads.ts）の単体テスト。
// modHostReads は、Mod（ユーザーが入れた拡張）が `$.env.get(name)` で環境変数を、`$.settings.read()` で
// 設定を読むときの窓口を作る。mod-session.ts で ModSession 生成時に使われる。
// 最大の目的は「API キー等の認証情報（credential）を Mod に渡さない」こと。検証の観点は大きく次の 3 つ:
//   1. reads.env(name): 認証情報らしい名前の変数、設定で認証情報として参照されている変数、
//      認証情報の値を含む変数は undefined を返す
//   2. reads.settings(): 各設定ソース（user / project / policy）とマージ結果から認証情報を取り除いて返す
//   3. 元の設定オブジェクト（セッションが実際に使うもの）は書き換えない
// 【補足】テスト中の 'fixture-...' や 'sk-1' などは、本物ではないダミーの秘密値。

type Json = Record<string, unknown>;

// A source as loaded: `raw` is the file before `$VAR` references resolve.
// 読み込み済みの設定ソース 1 つ分を作る。`raw` は `$VAR` 参照を展開する前のファイル内容。
// 【補足】settings は環境変数展開後の値、originalSettings は展開前の値。両者を比べると
// 「どこに何の変数が展開されたか」が分かるため、展開前後が異なるケースを作るのに使う。
const file = (settings: Json, raw: Json = settings) =>
  ({ settings, originalSettings: raw, path: '' }) as SettingsFile;

// 【補足】テスト用の LoadedSettings（packages/cli/src/config/settings.ts）を組み立てるヘルパー。
// user / workspace（= project）/ system（= policy）の各スコープと、マージ済み設定（merged）を指定できる。
// isTrusted はワークスペース（フォルダ）が信頼済みかどうか。未信頼ならプロジェクト設定は使われない。
// user には加工済み SettingsFile（'originalSettings' を持つ）もそのまま渡せる。
const loaded = (
  scopes: {
    user?: Json | SettingsFile;
    workspace?: Json;
    system?: Json;
    merged?: Json;
  },
  isTrusted = true,
) =>
  ({
    user:
      scopes.user && 'originalSettings' in scopes.user
        ? scopes.user
        : file((scopes.user as Json | undefined) ?? {}),
    workspace: file(scopes.workspace ?? {}),
    system: file(scopes.system ?? {}),
    systemDefaults: file({}),
    merged: scopes.merged ?? {},
    isTrusted,
    workspaceSettingsActive: true,
  }) as unknown as LoadedSettings;

describe('modHostReads', () => {
  // 【補足】普通の変数（HOME）は読めるが、名前が認証情報らしいもの（OPENAI_API_KEY, GITHUB_TOKEN）と、
  // modelProviders の envKey で「API キーを入れる変数」と指定されたもの（大文字小文字を問わず MY_LLM）は隠す。
  it('reads variables but the credentials and the ones a provider names', () => {
    const reads = modHostReads(
      loaded({
        merged: { modelProviders: { openai: [{ envKey: 'my_llm' }] } },
      }),
      {
        HOME: '/home/someone',
        OPENAI_API_KEY: 'sk-1',
        GITHUB_TOKEN: 'ghp-1',
        MY_LLM: 'secret',
      },
    );
    expect(reads.env('HOME')).toBe('/home/someone');
    expect(reads.env('UNSET')).toBeUndefined();
    expect(reads.env('OPENAI_API_KEY')).toBeUndefined();
    expect(reads.env('GITHUB_TOKEN')).toBeUndefined();
    expect(reads.env('MY_LLM')).toBeUndefined();
  });

  // 【補足】apiKeyEnv の値に前後の空白があっても、空白込みの名前・トリム後の名前の両方を隠すこと。
  it('hides the literal and trimmed forms of configured credential names', () => {
    const apiKeyEnv = '  OMNI_UPLOAD_INPUT  ';
    const reads = modHostReads(
      loaded({ user: { omni: { delivery: { upload: { apiKeyEnv } } } } }),
      {
        [apiKeyEnv]: 'fixture-literal-name',
        OMNI_UPLOAD_INPUT: 'fixture-trimmed-name',
        PUBLIC_LABEL: 'public',
      },
    );
    expect(reads.env(apiKeyEnv)).toBeUndefined();
    expect(reads.env('OMNI_UPLOAD_INPUT')).toBeUndefined();
    expect(reads.env('PUBLIC_LABEL')).toBe('public');
  });

  // 【補足】settings() が各ソース（layers）とマージ結果から認証情報を取り除くこと:
  // security.auth.apiKey、settings.env 内の認証情報系変数、MCP サーバーの env と headers が消える。
  // 一方、envKey の値（変数名 'MY_LLM' 自体）は秘密ではないので残る。system スコープは 'policy' として出る。
  it('gives each source and the merge without credentials', () => {
    const user = {
      general: { vimMode: true },
      security: { auth: { selectedType: 'openai', apiKey: 'sk-1' } },
      env: { OPENAI_API_KEY: 'sk-1', MY_LLM: 'secret', EDITOR: 'vim' },
      modelProviders: { openai: [{ id: 'm', envKey: 'MY_LLM' }] },
      mcpServers: {
        github: {
          command: 'github-mcp',
          env: { GITHUB_PAT: 'pat' },
          headers: { 'X-Team': 'core' },
        },
      },
      model: { sessionTokenLimit: 1000 },
    };
    const { layers, merged } = modHostReads(
      loaded({ user, system: { general: { vimMode: false } }, merged: user }),
      {},
    ).settings();
    const clean = {
      general: { vimMode: true },
      security: { auth: { selectedType: 'openai' } },
      env: { EDITOR: 'vim' },
      modelProviders: { openai: [{ id: 'm', envKey: 'MY_LLM' }] },
      mcpServers: { github: { command: 'github-mcp' } },
      model: { sessionTokenLimit: 1000 },
    };
    expect(merged).toEqual(clean);
    expect(layers).toEqual([
      { source: 'user', settings: clean },
      { source: 'policy', settings: { general: { vimMode: false } } },
    ]);
    // What the session runs under is left as it was.
    // セッションが実際に使う設定はそのまま（元オブジェクトを破壊的に変更せず、コピーから除去している）。
    expect(user.security.auth.apiKey).toBe('sk-1');
  });

  // 【補足】設定の文字列の中に認証情報の値（ここでは GITHUB_TOKEN の値）が含まれていたら、その値ごと省く。
  // 配列の要素も 1 つずつ判定される。
  it('leaves out a string that holds a credential once resolved', () => {
    const resolved = {
      tools: { command: 'curl -H "Bearer ghp-123456"', timeout: 30 },
      mcpServers: { docs: { args: ['--key', 'ghp-123456', '--verbose'] } },
    };
    const { merged } = modHostReads(loaded({ merged: resolved }), {
      GITHUB_TOKEN: 'ghp-123456',
    }).settings();
    expect(merged).toEqual({
      tools: { timeout: 30 },
      mcpServers: { docs: { args: ['--key', '--verbose'] } },
    });
  });

  // 【補足】MCP サーバー設定の配列の中のオブジェクトにある env / headers も除去されること（深い階層も対象）。
  it('redacts environment and headers in arrays inside MCP server data', () => {
    const mcpServers = {
      docs: {
        command: 'docs-mcp',
        args: ['--verbose'],
        extra: [{ env: { CUSTOM: 'hidden' }, headers: { 'X-Team': 'core' } }],
      },
    };
    const { merged } = modHostReads(
      loaded({ merged: { mcpServers } }),
      {},
    ).settings();

    expect(merged).toEqual({
      mcpServers: {
        docs: {
          command: 'docs-mcp',
          args: ['--verbose'],
          extra: [{}],
        },
      },
    });
  });

  // 【補足】MCP サーバーの env / headers で `${VAR}` / `$VAR` として参照される変数は、名前が無害そうでも
  // 認証情報として扱い隠す。httpUrl のように認証情報でないフィールドから参照される変数（MCP_URL）は読める。
  it('hides the variables an MCP server passes in its environment or headers', () => {
    const mcpServers = {
      stdio: { env: { AUTH: '${MCP_INPUT}', BRAVE_KEY: '${BRAVE_KEY}' } },
      http: { headers: { 'X-Auth': '$MCP_HEADER' }, httpUrl: '$MCP_URL' },
    };
    const reads = modHostReads(loaded({ user: { mcpServers } }), {
      MCP_INPUT: 'fixture-input',
      BRAVE_KEY: 'fixture-brave',
      MCP_HEADER: 'fixture-header',
      MCP_URL: 'https://mcp.example',
    });
    expect(reads.env('MCP_INPUT')).toBeUndefined();
    expect(reads.env('BRAVE_KEY')).toBeUndefined();
    expect(reads.env('MCP_HEADER')).toBeUndefined();
    expect(reads.env('MCP_URL')).toBe('https://mcp.example');
  });

  // 【補足】組み込みチャネル（WeCom / Feishu 等）の encodingAESKey・encryptKey・webhookUrl は名前が認証情報らしく
  // ないが秘密なので除去し、そこから参照される変数も隠す。webhookHost は公開情報なので残る。
  // pluginConfigs（プラグイン側の設定）内の webhookUrl は組み込みチャネルではないので対象外。
  it('redacts built-in channel credentials and classifies their references', () => {
    const channels = {
      callback: {
        type: 'wecom-callback',
        encodingAESKey: '$CHANNEL_INPUT',
        webhookHost: '$CHANNEL_HOST',
      },
      feishu: { type: 'feishu', encryptKey: '$FEISHU_INPUT' },
      webhook: { type: 'feishu-webhook', webhookUrl: '$WEBHOOK_INPUT' },
    };
    const pluginConfigs = {
      fixture: { channels: { docs: { webhookUrl: 'public-url' } } },
    };
    const user = { channels, pluginConfigs };
    const reads = modHostReads(loaded({ user, merged: user }), {
      CHANNEL_INPUT: 'fixture-channel',
      CHANNEL_HOST: 'host.example',
    });
    expect(reads.env('CHANNEL_INPUT')).toBeUndefined();
    expect(reads.env('CHANNEL_HOST')).toBe('host.example');

    const { merged, layers } = reads.settings();
    const clean = {
      channels: {
        callback: { type: 'wecom-callback', webhookHost: '$CHANNEL_HOST' },
        feishu: { type: 'feishu' },
        webhook: { type: 'feishu-webhook' },
      },
      pluginConfigs,
    };
    expect(merged).toEqual(clean);
    expect(layers).toEqual([{ source: 'user', settings: clean }]);
  });

  it('hides a settings.env entry that copies a credential, however deep', () => {
    // The credential came from a file the environment no longer holds.
    // 認証情報は、今は環境変数に存在しないファイル（.env 等）から来たもの。
    // 【補足】展開前の設定では LLM='$OPENAI_API_KEY'、LLM_COPY='${LLM}' と認証情報をコピーしている。
    // 何段コピーしても隠されること、またコピーされた値と同じ値を持つ変数も読めないことを確認する。
    const reads = modHostReads(
      loaded({
        user: file(
          {
            env: {
              LLM: 'sk-fixture-1',
              LLM_COPY: 'sk-fixture-1',
              EDITOR: 'vim',
            },
          },
          {
            env: { LLM: '$OPENAI_API_KEY', LLM_COPY: '${LLM}', EDITOR: 'vim' },
          },
        ),
      }),
      { LLM: 'sk-fixture-1', LLM_COPY: 'sk-fixture-1', EDITOR: 'vim' },
    );
    expect(reads.env('LLM')).toBeUndefined();
    expect(reads.env('LLM_COPY')).toBeUndefined();
    expect(reads.env('EDITOR')).toBe('vim');
    expect(reads.settings().merged).toEqual({});
    expect(reads.settings().layers).toEqual([
      { source: 'user', settings: { env: { EDITOR: 'vim' } } },
    ]);
  });

  // 【補足】設定読み込み後に GITHUB_TOKEN の値が変わった（ghp-home-1 → ghp-work-2）場合でも、
  // 読み込み時に展開された古い値（ghp-home-1）を含む設定や変数は隠すこと。
  // 展開前後の文字列を比べて「変数が埋め込まれた部分」を割り出している。
  it('leaves out what a credential resolved to when the variable has changed since', () => {
    const resolved = {
      tools: { command: 'curl -H "Bearer ghp-home-1"', timeout: 30 },
    };
    const reads = modHostReads(
      loaded({
        user: file(resolved, {
          tools: { command: 'curl -H "Bearer $GITHUB_TOKEN"', timeout: 30 },
        }),
        merged: resolved,
      }),
      { GITHUB_TOKEN: 'ghp-work-2', COPY: 'x ghp-home-1' },
    );
    const clean = { tools: { timeout: 30 } };
    expect(reads.settings()).toEqual({
      merged: clean,
      layers: [{ source: 'user', settings: clean }],
    });
    expect(reads.env('COPY')).toBeUndefined();
  });

  // 【補足】`${GITHUB_TOKEN}${EDITOR_BIN}` のように変数が隣接していると、展開後の文字列のどこまでが
  // 認証情報だったか一意に決められない。その場合は安全側に倒し、その値全体を省く。
  it('omits a loaded value with ambiguous credential substitutions', () => {
    const resolved = {
      tools: { command: 'run fixture-old-value/bin/vi', timeout: 30 },
    };
    const reads = modHostReads(
      loaded({
        user: file(resolved, {
          tools: { command: 'run ${GITHUB_TOKEN}${EDITOR_BIN}', timeout: 30 },
        }),
        merged: resolved,
      }),
      {
        GITHUB_TOKEN: 'fixture-new-value',
        EDITOR_BIN: '/bin/vi',
        COMMAND_LABEL: resolved.tools.command,
      },
    );
    const clean = { tools: { timeout: 30 } };
    expect(reads.settings()).toEqual({
      merged: clean,
      layers: [{ source: 'user', settings: clean }],
    });
    expect(reads.env('COMMAND_LABEL')).toBeUndefined();
  });

  // 【補足】区切り '::' があり認証情報部分（fixture-old-value）の境界が一意に決まるケース。
  // その部分と同じ値を持つ変数（ORDINARY_LABEL）も隠し、公開変数（EDITOR_BIN）は読めたままにする。
  it('withholds a stale value with unique boundaries among ambiguous public substitutions', () => {
    const resolved = {
      tools: { command: 'run fixture-old-value::/bin/vi --wait' },
    };
    const reads = modHostReads(
      loaded({
        user: file(resolved, {
          tools: {
            command: 'run ${GITHUB_TOKEN}::${EDITOR_BIN}${PUBLIC_SUFFIX}',
          },
        }),
        merged: resolved,
      }),
      {
        GITHUB_TOKEN: 'fixture-new-value',
        EDITOR_BIN: '/bin/vi',
        PUBLIC_SUFFIX: ' --wait',
        ORDINARY_LABEL: 'fixture-old-value',
      },
    );
    expect(reads.settings().merged).toEqual({ tools: {} });
    expect(reads.env('ORDINARY_LABEL')).toBeUndefined();
    expect(reads.env('EDITOR_BIN')).toBe('/bin/vi');
  });

  // 【補足】区切り '::' が公開値の中にも現れる（境界候補が複数ある）場合でも、確実に認証情報だと言える部分
  // （fixture-old-value）のコピーは隠すこと。
  it('withholds copies of the guaranteed credential portion when a delimiter repeats', () => {
    const publicValue = '/bin/vi::--wait';
    const oldValue = 'fixture-old-value';
    const command = `run ${oldValue}::${publicValue}`;
    const resolved = { tools: { command, timeout: 30 } };
    const reads = modHostReads(
      loaded({
        user: file(resolved, {
          tools: { command: 'run ${GITHUB_TOKEN}::${EDITOR_BIN}', timeout: 30 },
        }),
        merged: resolved,
      }),
      {
        GITHUB_TOKEN: 'fixture-new-value',
        EDITOR_BIN: publicValue,
        ORDINARY_LABEL: oldValue,
      },
    );
    expect(reads.settings().merged).toEqual({ tools: { timeout: 30 } });
    expect(reads.env('ORDINARY_LABEL')).toBeUndefined();
    expect(reads.env('EDITOR_BIN')).toBe(publicValue);
  });

  // 【補足】未設定の変数は展開されず `$GITHUB_TOKEN` という文字列のまま残る。これは秘密ではないので、
  // 設定もそれを含む変数（NOTE）もそのまま読める（過剰に隠さないことの確認）。
  it('takes the placeholder an unset credential leaves for no secret', () => {
    const resolved = { tools: { command: 'run /bin/vi $GITHUB_TOKEN' } };
    const reads = modHostReads(
      loaded({
        user: file(resolved, {
          tools: { command: 'run $EDITOR_BIN $GITHUB_TOKEN' },
        }),
        merged: resolved,
      }),
      { NOTE: 'set $GITHUB_TOKEN first' },
    );
    expect(reads.settings().merged).toEqual(resolved);
    expect(reads.env('NOTE')).toBe('set $GITHUB_TOKEN first');
  });

  // 【補足】未展開の認証情報マーカー `${My_TOKEN}` と一部が共通する公開テキスト（`${My_PROJECT}` を含む note）は
  // 誤って隠さないこと。
  it('keeps public text that shares part of an unresolved credential marker', () => {
    const note = 'Set ${My_PROJECT} when configuring the workspace';
    const resolved = { tools: { command: '${My_TOKEN}_end', note } };
    const reads = modHostReads(
      loaded({
        user: file(resolved, {
          tools: { command: '${My_TOKEN}_${PUBLIC_SUFFIX}', note },
        }),
        merged: resolved,
      }),
      { NOTE: note, PUBLIC_SUFFIX: 'end' },
    );
    expect(reads.env('NOTE')).toBe(note);
    expect(reads.settings().merged).toEqual({ tools: { note } });
  });

  // 【補足】マージ結果に現れなくても、どれか 1 つのソース（ここでは workspace）が envKey で指していれば隠す。
  it('hides a variable that only one source names', () => {
    const reads = modHostReads(
      loaded({
        workspace: { modelProviders: { openai: [{ envKey: 'TEAM_LLM' }] } },
      }),
      { TEAM_LLM: 'secret' },
    );
    expect(reads.env('TEAM_LLM')).toBeUndefined();
  });

  // 【補足】user 設定の apiKeyEnv が `${UPLOAD_INPUT_NAME}` 経由で USER_UPLOAD_INPUT を指し、policy（system）設定が
  // それを上書きしている場合でも、上書きされた側・上書きした側の両方の変数を隠すこと。
  it('hides a credential named by a resolved layer that policy overrides', () => {
    const upload = (apiKeyEnv: string) => ({
      omni: { delivery: { upload: { apiKeyEnv } } },
    });
    const policy = upload('OPERATOR_UPLOAD_INPUT');
    const reads = modHostReads(
      loaded({
        user: file(upload('USER_UPLOAD_INPUT'), upload('${UPLOAD_INPUT_NAME}')),
        system: policy,
        merged: policy,
      }),
      {
        UPLOAD_INPUT_NAME: 'USER_UPLOAD_INPUT',
        USER_UPLOAD_INPUT: 'fixture-user-value',
        OPERATOR_UPLOAD_INPUT: 'fixture-policy-value',
      },
    );
    expect(reads.env('USER_UPLOAD_INPUT')).toBeUndefined();
    expect(reads.env('OPERATOR_UPLOAD_INPUT')).toBeUndefined();
  });

  // 【補足】展開後の値にたまたま `$EXAMPLE_TOKEN` という文字列が含まれていても、それは展開された変数ではないので、
  // EDITOR_LABEL / HELP_TEXT の公開値は残す（EXAMPLE_TOKEN 自体は名前が認証情報らしいので隠す）。
  it('keeps public env settings when resolved text contains a literal variable marker', () => {
    const literal = 'The docs mention $EXAMPLE_TOKEN';
    const policy = { env: { EDITOR_LABEL: 'editor' } };
    const user = { env: { EDITOR_LABEL: literal, HELP_TEXT: literal } };
    const reads = modHostReads(
      loaded({
        user: file(user, {
          env: {
            EDITOR_LABEL: '${PUBLIC_LABEL}',
            HELP_TEXT: '${PUBLIC_LABEL}',
          },
        }),
        system: policy,
        merged: { env: { ...user.env, ...policy.env } },
      }),
      {
        PUBLIC_LABEL: literal,
        EDITOR_LABEL: 'editor',
        HELP_TEXT: literal,
        EXAMPLE_TOKEN: 'fixture-value',
      },
    );
    expect(reads.env('EDITOR_LABEL')).toBe('editor');
    expect(reads.env('HELP_TEXT')).toBe(literal);
    expect(reads.env('EXAMPLE_TOKEN')).toBeUndefined();
    expect(reads.settings().merged).toEqual({
      env: { EDITOR_LABEL: 'editor', HELP_TEXT: literal },
    });
  });

  // 【補足】信頼されていないフォルダ（isTrusted=false）ではプロジェクト設定を layers に含めず、
  // その設定の envKey による「隠す指定」も効かない（PROJECT_LABEL は読める）。また空のソースは layers から省かれる。
  // 信頼済みなら workspace は source: 'project' として出る。
  it("leaves out an untrusted folder's settings and the empty sources", () => {
    const settings = {
      workspace: {
        general: { vimMode: true },
        modelProviders: { openai: [{ envKey: 'PROJECT_LABEL' }] },
      },
    };
    const reads = modHostReads(loaded(settings, false), {
      PROJECT_LABEL: 'public',
    });
    expect(reads.settings().layers).toEqual([]);
    expect(reads.env('PROJECT_LABEL')).toBe('public');
    expect(modHostReads(loaded(settings), {}).settings().layers).toEqual([
      { source: 'project', settings: settings.workspace },
    ]);
  });
});
