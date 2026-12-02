/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted セッション（サーバーでホストされるエージェント実行）に公開される
// 「Skill（指示テキストのパッケージ）」と「拡張コマンド（extension command）」のカタログを扱う。
// 主な責務:
// 1. 永続ストアに保存された Skill 一覧（JSON）を参照（durable ref）経由で読み込み、厳密に検証する
//    （parseSessionSkillsRef / readHostedSkills / parseHostedSkills）
// 2. モデルに渡すシステム指示文・skill ツールの関数宣言（FunctionDeclaration）を生成する
// 3. ユーザーの「/skill名」入力やモデルの skill ツール呼び出しを検証し、Skill 本文を返す
// 主な利用箇所: hosted-harness-session/session-open.ts（カタログ構築）、hosted-harness-model.ts
// （instructions / invocations）、hosted-workspace-tool-turn.ts と hosted-runtime-recovery.ts
// （declaration / validationError / response）。
import { createHash } from 'node:crypto';
import type { FunctionDeclaration } from '@google/genai';
import { MANAGED_SKILL_BODY_MAX_BYTES } from '@qwen-code/qwen-code-core/extension/managed-skill-content.js';
import { validateSkillName } from '@qwen-code/qwen-code-core/skills/types.js';
import { renderAvailableSkillsBlock } from '@qwen-code/qwen-code-core/tools/skill-utils.js';
import type { ManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-storage.js';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

// 【補足】カタログ JSON 全体の上限サイズ（2 MiB）。参照の byteLength 検査と実データ検査の両方で使う。
export const HOSTED_SKILL_CATALOG_MAX_BYTES = 2 * 1024 * 1024;
// 【補足】skill ツールはユーザー承認を求められない（指示文を読むだけの呼び出しのため）。
// PreToolUse Hook が承認要求（ask）を返した場合などに使う拒否メッセージ。
// 呼び出し元: hosted-workspace-tool-turn.ts、hosted-runtime-recovery.ts。
export const HOSTED_SKILL_APPROVAL_REFUSAL =
  'Hosted Skill loading cannot request approval; the PreToolUse Hook must allow or deny this instruction-only call.';
// 【補足】skill ツールと他の Workspace ツールが同じツール呼び出しバッチに混在した場合の拒否メッセージ。
// Skill の指示を読んでから次のバッチでツールを使わせる設計。
// 呼び出し元: hosted-workspace-tool-turn.ts、hosted-runtime-recovery.ts。
export const HOSTED_SKILL_BATCH_REFUSAL =
  'Load Skills in a separate tool batch before calling Workspace tools.';

// 【補足】公開 Skill 1 件の形。フィールド名が snake_case なのは、外部（管理サーバー側）の
// JSON 形式をそのまま受け取るため【推測】。
// - body: モデルに渡す指示本文
// - base_directory: Session 作業ディレクトリからの相対パス（アセット解決の基準）
// - asset_directory: extension:// 形式のアセット置き場（base_directory より優先して案内される）
// - model_invocable / user_invocable: false のときモデル起点／ユーザー起点の呼び出しを禁止
//   （未指定なら許可扱い）
// readonly は Java の final フィールドに近い（ただしコンパイル時チェックのみ）。
export interface HostedSkill {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly base_directory?: string;
  readonly model_invocable?: boolean;
  readonly user_invocable?: boolean;
  readonly asset_directory?: string;
}

// 【補足】拡張（extension）が提供するコマンド。prompt はコマンド展開に使うテンプレート。
// Skill と違い、response() では直接返さず、durable なコマンド展開パイプラインで扱う。
export interface HostedCommand {
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
  readonly extensionId: string;
  readonly modelInvocable: boolean;
  readonly argumentHint?: string;
}

// 【補足】リクエスト本文などから受け取った「Session Skills への永続参照（durable ref）」を検証する。
// undefined は「指定なし」としてそのまま返す。kind / schemaVersion / サイズ上限が想定外なら例外。
// 呼び出し元: hosted-harness-session/session-open.ts、workspace-restore.ts。
export function parseSessionSkillsRef(
  value: unknown,
): ManagedSessionDurableRef | undefined {
  if (value === undefined) return undefined;
  const ref = assertManagedSessionDurableRef(
    value as ManagedSessionJsonValue,
    'Session Skills',
  );
  if (
    ref.kind !== 'managed-agent-skills' ||
    ref.schemaVersion !== 1 ||
    ref.byteLength > HOSTED_SKILL_CATALOG_MAX_BYTES
  )
    throw new Error('Invalid Session Skills reference.');
  return ref;
}

// 【補足】2 つの参照が同一内容を指すかを全フィールドで比較する。両方 undefined なら true
// （?. により undefined === undefined となるため）。セッション再開時に、保存済みの参照と
// 要求された参照が食い違っていないかの判定に使う（session-open.ts）。
export function sameSessionSkillsRef(
  a: ManagedSessionDurableRef | undefined,
  b: ManagedSessionDurableRef | undefined,
): boolean {
  return (
    a?.resourceId === b?.resourceId &&
    a?.kind === b?.kind &&
    a?.schemaVersion === b?.schemaVersion &&
    a?.byteLength === b?.byteLength &&
    a?.digest === b?.digest
  );
}

// 【補足】戻り値型 never は「必ず例外を投げて戻らない」ことを表す（Java には無い型）。
// これにより呼び出し後の型の絞り込みが効く。
function invalid(): never {
  throw new Error('Invalid Hosted skill catalog.');
}

// 【補足】空白のみでなく、不正サロゲートを含まず、UTF-8 で maxBytes 以下の文字列かを判定する。
// 戻り値型 `value is string` は型ガード（type guard）で、true のとき呼び出し側で
// value が string 型として扱われる（Java の instanceof パターンマッチに近い）。
function boundedText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !/[\ud800-\udfff]/u.test(value) &&
    Buffer.byteLength(value, 'utf8') <= maxBytes
  );
}

// 【補足】未検証の値（JSON.parse 結果など）を HostedSkill 配列として厳密に検証して返す。
// 検証内容:
// 1. 配列であること、最大 256 件、JSON 全体が 2 MiB 以下
// 2. 各要素は既知のキーのみを持つオブジェクト（未知キーがあれば拒否）
// 3. name / description / body の長さ制限、真偽値フィールドの型、Skill 名の形式、名前の重複禁止
// 4. asset_directory は extension://<id>/... 形式で、'.' や '..' のセグメントを含まない
// 5. base_directory は制御文字・バックスラッシュ・コロン・空セグメント・'.'/'..' を含まない相対パス
//    （'.' 単体は許可）。パストラバーサル（ディレクトリ外への脱出）を防ぐ目的
// 失敗時は invalid() で例外。結果は Object.freeze で不変化し、未指定の任意項目はキーごと省く。
export function parseHostedSkills(value: unknown): readonly HostedSkill[] {
  if (
    !Array.isArray(value) ||
    value.length > 256 ||
    Buffer.byteLength(JSON.stringify(value), 'utf8') >
      HOSTED_SKILL_CATALOG_MAX_BYTES
  )
    invalid();
  const names = new Set<string>();
  return Object.freeze(
    value.map((item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) invalid();
      const skill = item as Record<string, unknown>;
      if (
        Object.keys(skill).some(
          (key) =>
            ![
              'name',
              'description',
              'body',
              'base_directory',
              'model_invocable',
              'user_invocable',
              'asset_directory',
            ].includes(key),
        ) ||
        !boundedText(skill['name'], 128) ||
        !boundedText(skill['description'], 4096) ||
        !boundedText(skill['body'], MANAGED_SKILL_BODY_MAX_BYTES)
      )
        invalid();
      for (const field of ['model_invocable', 'user_invocable']) {
        if (skill[field] !== undefined && typeof skill[field] !== 'boolean')
          invalid();
      }
      validateSkillName(skill['name']);
      if (names.has(skill['name'])) invalid();
      names.add(skill['name']);
      const base = skill['base_directory'];
      const asset = skill['asset_directory'];
      if (
        asset !== undefined &&
        (typeof asset !== 'string' ||
          !/^extension:\/\/[A-Za-z0-9._:-]+\/(?:[^\\\s]*\/?)$/u.test(asset) ||
          asset.split('/').some((part) => part === '..' || part === '.'))
      )
        invalid();
      if (base !== undefined) {
        if (
          !boundedText(base, 4096) ||
          /[\\:]/u.test(base) ||
          [...base].some((character) => {
            const code = character.codePointAt(0)!;
            return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
          }) ||
          (base !== '.' &&
            base
              .split('/')
              .some(
                (segment) => !segment || segment === '.' || segment === '..',
              ))
        )
          invalid();
      }
      // 【補足】`...(cond ? {} : { key: v })` はスプレッド構文で、条件に応じてキー自体を
      // 含めるかどうかを切り替えるイディオム（undefined の値を持つキーを作らないため）。
      return Object.freeze({
        name: skill['name'],
        description: skill['description'],
        body: skill['body'],
        ...(asset === undefined ? {} : { asset_directory: asset as string }),
        ...(base === undefined ? {} : { base_directory: base as string }),
        ...(skill['model_invocable'] === undefined
          ? {}
          : { model_invocable: skill['model_invocable'] as boolean }),
        ...(skill['user_invocable'] === undefined
          ? {}
          : { user_invocable: skill['user_invocable'] as boolean }),
      });
    }),
  );
}

// 【補足】永続参照（ref）が指すリソースをストアから読み込み、サイズと SHA-256 ダイジェストが
// 参照と一致することを確認してから JSON として解析・検証する（改ざん・破損検出）。
// TextDecoder の fatal: true により、不正な UTF-8 バイト列は例外になる。
// ref が無ければ空配列。resources は Pick<..., 'read'> で read メソッドだけを要求する
// （Pick はユーティリティ型で、必要なメンバーだけを抜き出した型を作る）。
// 呼び出し元: hosted-harness-session/session-open.ts、workspace-restore.ts。
export async function readHostedSkills(
  ref: ManagedSessionDurableRef | undefined,
  resources: Pick<ManagedSessionResourceStore, 'read'>,
): Promise<readonly HostedSkill[]> {
  if (!ref) return [];
  if (
    ref.kind !== 'managed-agent-skills' ||
    ref.schemaVersion !== 1 ||
    ref.byteLength > HOSTED_SKILL_CATALOG_MAX_BYTES
  )
    throw new Error('Invalid agent skills reference.');
  const bytes = await resources.read(ref);
  if (
    bytes.byteLength !== ref.byteLength ||
    createHash('sha256').update(bytes).digest('hex') !== ref.digest
  )
    throw new Error('Agent skills do not match their reference.');
  return parseHostedSkills(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
  );
}

// 【補足】Skill と拡張コマンドをまとめたカタログ。セッションごとに生成される
// （hosted-harness-session/session-open.ts、configuration-routes.ts で new される）。
// コンストラクタで Skill を再検証し、コマンド名が Skill 名や他コマンド名と重複しないことを確認する。
// `private readonly commands` はコンストラクタ引数プロパティ（parameter property）で、
// 引数宣言と同時にフィールドを定義・代入する TypeScript 独自の省略記法。
export class HostedSkillCatalog {
  private readonly skills: readonly HostedSkill[];

  constructor(
    skills: readonly HostedSkill[],
    private readonly commands: readonly HostedCommand[] = [],
  ) {
    this.skills = parseHostedSkills(skills);
    const names = new Set(this.skills.map((skill) => skill.name));
    for (const command of commands) {
      validateSkillName(command.name);
      if (
        names.has(command.name) ||
        !boundedText(command.description, 4096) ||
        !boundedText(command.prompt, 512 * 1024)
      )
        invalid();
      names.add(command.name);
    }
  }

  // 【補足】公開 Skill 一覧（拡張コマンドは含まない）。
  entries(): readonly HostedSkill[] {
    return this.skills;
  }

  // 【補足】skill ツール引数の skill 名が拡張コマンドに一致すれば、そのコマンドを返す。
  command(args: unknown): HostedCommand | undefined {
    if (!args || typeof args !== 'object') return undefined;
    return this.commands.find(
      (command) => command.name === (args as { skill?: unknown }).skill,
    );
  }

  // 【補足】ユーザー入力「/name 引数...」から、拡張コマンドの場合に限り引数部分を切り出す。
  // 例: prompt = "  /deploy  prod" → { args: "prod" }。Skill の場合は引数を受け付けないので {}。
  // 呼び出し元: hosted-harness-model.ts（ユーザー起点の skill ツール呼び出しを合成する箇所）。
  userArguments(name: string, prompt: string): { args?: string } {
    return this.commands.some((command) => command.name === name)
      ? {
          args: prompt
            .trimStart()
            .slice(name.length + 1)
            .trimStart(),
        }
      : {};
  }

  // 【補足】モデルが呼び出せる Skill / コマンドの一覧をシステム指示文として生成する。
  // 1 つも無ければ undefined（指示文を付けない）。
  // 呼び出し元: hosted-harness-model.ts、hosted-harness-session/lifecycle-routes.ts。
  instructions(): string | undefined {
    const available = [
      ...this.skills.filter((skill) => skill.model_invocable !== false),
      ...this.commands
        .filter((command) => command.modelInvocable)
        .map((command) => ({
          name: command.name,
          description: command.description,
        })),
    ];
    if (!available.length) return undefined;
    return `The following published skills are available. Use the skill tool to load their instructions when relevant.\n${renderAvailableSkillsBlock(available)}`;
  }

  // 【補足】プロンプト先頭から連続する「/名前」を読み取り、ユーザーが明示的に起動した
  // Skill / コマンド名の一覧を返す。手順:
  // 1. 先頭の「/名前」にマッチしなければ終了
  // 2. 名前がユーザー起動可能な Skill でもコマンドでもなければ終了
  // 3. 名前を記録。コマンドなら残りは引数なのでそこで終了
  // 4. Skill なら、マッチ部分を除いた残りで繰り返す（例: "/a /b 本文" → ['a', 'b']）
  // `for (;;)` は無限ループ（Java と同じ）。Set で重複を除く。
  // 呼び出し元: hosted-harness-model.ts（ユーザー起点の skill 呼び出し合成）。
  invocations(prompt: string): string[] {
    const names = new Set<string>();
    let remaining = prompt;
    for (;;) {
      const match = /^\s*\/([^\s/]+)(?=\s|$)/u.exec(remaining);
      if (
        !match ||
        (!this.skills.some(
          (skill) => skill.name === match[1] && skill.user_invocable !== false,
        ) &&
          !this.commands.some((command) => command.name === match[1]))
      )
        return [...names];
      names.add(match[1]);
      if (this.commands.some((command) => command.name === match[1]))
        return [...names];
      remaining = remaining.slice(match[0].length);
    }
  }

  // 【補足】モデルに渡す skill ツールの関数宣言（Tool Calling 用 JSON Schema）を作る。
  // enum にはモデル起動可能な名前だけを列挙する。モデル起動可能なものが無くても、
  // コマンドが 1 つでもあれば宣言を返す（ユーザー起点のコマンド実行に skill ツールが必要なため【推測】）。
  // コマンドがある場合のみ args パラメータを追加する。
  // 呼び出し元: hosted-workspace-tool-turn.ts。
  declaration(): FunctionDeclaration | undefined {
    const available = [
      ...this.skills.filter((skill) => skill.model_invocable !== false),
      ...this.commands.filter((command) => command.modelInvocable),
    ];
    if (!available.length && !this.commands.length) return undefined;
    return {
      name: 'skill',
      description:
        'Load the instructions of a published skill in a separate batch before calling other tools. Loading does not run scripts or change tool permissions.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          skill: {
            type: 'string',
            enum: available.map((skill) => skill.name),
          },
          ...(this.commands.length ? { args: { type: 'string' } } : {}),
        },
        required: ['skill'],
        additionalProperties: false,
      },
    };
  }

  // 【補足】skill ツール呼び出し引数を検証し、問題があればモデル／ユーザーに返すエラー文、
  // 問題なければ undefined を返す。検証内容:
  // - コマンドなら skill と args（文字列）以外のキーを禁止、Skill なら skill キーのみ許可
  // - コマンド: モデル起点で modelInvocable=false なら拒否
  // - Skill: 公開されていない名前は拒否。origin に応じて model_invocable / user_invocable を確認
  // origin 未指定時は起点チェックを行わない（response() からの呼び出し）。
  // 呼び出し元: hosted-workspace-tool-turn.ts、hosted-runtime-recovery.ts。
  validationError(
    args: unknown,
    origin?: 'user' | 'model',
  ): string | undefined {
    if (!args || typeof args !== 'object' || Array.isArray(args))
      return 'Hosted Skill requires only a skill name.';
    const values = args as Record<string, unknown>;
    const command = this.command(args);
    if (
      (command
        ? Object.keys(values).some((key) => !['skill', 'args'].includes(key)) ||
          (values['args'] !== undefined && typeof values['args'] !== 'string')
        : Object.keys(values).length !== 1) ||
      typeof values['skill'] !== 'string'
    )
      return 'Hosted Skill requires only a skill name; arguments and activation options are unsupported.';
    if (command)
      return origin === 'model' && !command.modelInvocable
        ? 'This command may only be invoked by the user.'
        : undefined;
    if (!this.skills.some((skill) => skill.name === values['skill']))
      return `Skill ${JSON.stringify(values['skill'])} is not published for this Session.`;
    const skill = this.skills.find((entry) => entry.name === values['skill'])!;
    if (origin === 'model' && skill.model_invocable === false)
      return 'This Skill may only be invoked by the user.';
    if (origin === 'user' && skill.user_invocable === false)
      return 'This Skill is not user-invocable.';
    return undefined;
  }

  // 【補足】skill ツールの実行結果としてモデルに返すテキスト（基準ディレクトリの案内 + Skill 本文）。
  // 検証エラーやコマンド指定時は例外（コマンドは別パイプラインで展開されるため）。
  // asset_directory があればそれを、無ければ base_directory（既定は '.'）を基準として案内する。
  // 呼び出し元: hosted-workspace-tool-turn.ts、hosted-runtime-recovery.ts。
  response(args: unknown): string {
    const error = this.validationError(args);
    if (error) throw new Error(error);
    const name = (args as { skill: string }).skill;
    if (this.command(args))
      throw new Error(
        'Extension commands require the durable command expansion pipeline.',
      );
    const skill = this.skills.find((entry) => entry.name === name)!;
    return skill.asset_directory
      ? `Base directory for this skill: ${skill.asset_directory}\nResolve asset paths relative to this directory with the Workspace tools.\n\n${skill.body}\n`
      : `Base directory for this skill relative to the Session working directory: ${skill.base_directory ?? '.'}\nResolve asset paths relative to this directory with the Workspace tools.\n\n${skill.body}\n`;
  }
}
