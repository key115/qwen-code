/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI に同梱（bundled）されたスキル（例: review）を
// `/<スキル名>` のスラッシュコマンドとして公開するローダー（ICommandLoader 実装）。
// - 呼び出し元: packages/cli/src/ui/hooks/slashCommandProcessor.ts / ui/opentui/slash-dispatch.ts /
//   nonInteractiveCliCommands.ts で CommandService.create() に渡される。
// - スキル一覧は core の SkillManager.listSkills({ level: 'bundled' }) から取得する。
// - コマンド実行時はスキル本文をプロンプトとして組み立て、`submit_prompt` を返して LLM に送らせる。
// - ユーザー／プロジェクト／拡張機能のスキルは SkillCommandLoader.ts が別途扱う。
import type { Config } from '@qwen-code/qwen-code-core';
import {
  createDebugLogger,
  appendToLastTextPart,
  buildSkillLlmContent,
  getTurnSkillSnapshot,
  getSkillSource,
  applySkillSideEffects,
} from '@qwen-code/qwen-code-core';
import { dirname } from 'node:path';
import type { ICommandLoader } from './types.js';
import type {
  SlashCommand,
  SlashCommandActionReturn,
} from '../ui/commands/types.js';
import { CommandKind } from '../ui/commands/types.js';
import { t } from '../i18n/index.js';
import {
  writeSkillArgs,
  clearSkillArgs,
  staleArgsWarning,
  skillArgsNote,
  skillArgsPath,
} from './skill-args-file.js';

const debugLogger = createDebugLogger('BUNDLED_SKILL_LOADER');

/**
 * Loads bundled skills as slash commands, making them directly invocable
 * via /<skill-name> (e.g., /review).
 *
 * 日本語
 * 同梱スキルをスラッシュコマンドとして読み込み、/<skill-name>（例: /review）で直接呼び出せるようにする。
 */
export class BundledSkillLoader implements ICommandLoader {
  constructor(private readonly config: Config | null) {}

  // 【補足】ベアモード（bare mode: 拡張機能やスキルを読み込まない最小構成）や SkillManager 不在時は空配列。
  // 例外も握りつぶして空配列を返し、スキル読み込み失敗がコマンド全体の初期化を止めないようにしている。
  async loadCommands(_signal: AbortSignal): Promise<SlashCommand[]> {
    if (this.config?.getBareMode?.()) {
      debugLogger.debug('Bare mode enabled, skipping bundled skills');
      return [];
    }

    const skillManager = this.config?.getSkillManager();
    if (!skillManager) {
      debugLogger.debug('SkillManager not available, skipping bundled skills');
      return [];
    }

    try {
      const allSkills = await skillManager.listSkills({ level: 'bundled' });

      // Hide skills whose allowedTools require cron when cron is disabled
      // cron が無効な場合、allowedTools に cron 系ツールを必要とするスキルを隠す
      const cronEnabled = this.config?.isCronEnabled() ?? false;
      const cronVisible = allSkills.filter((skill) => {
        if (
          !cronEnabled &&
          skill.allowedTools?.some((t) => t.startsWith('cron_'))
        ) {
          debugLogger.debug(
            `Hiding skill "${skill.name}" because cron is not enabled`,
          );
          return false;
        }
        return true;
      });

      // Apply user-controlled `skills.disabled` filter HERE so disabling a
      // bundled skill cannot accidentally hide a same-named built-in
      // command or MCP prompt (which would happen if we routed this
      // through `CommandService`'s global denylist instead).
      //
      // 日本語
      // ユーザー設定の `skills.disabled` フィルタはここで適用する。こうすることで、同梱スキルを無効化しても
      // 同名の組み込みコマンドや MCP プロンプトを誤って隠すことがない（`CommandService` の
      // グローバルな拒否リスト経由にすると、そうなってしまう）。
      const disabled =
        this.config?.getDisabledSkillNames() ?? new Set<string>();
      const skills = cronVisible.filter(
        (skill) => !disabled.has(skill.name.toLowerCase()),
      );

      debugLogger.debug(
        `Loaded ${skills.length} bundled skill(s) as slash commands; ${cronVisible.length - skills.length} hidden by skills.disabled`,
      );

      // 【補足】スキル定義を SlashCommand に変換する。modelDescription / whenToUse / modelInvocable は
      // モデル側（Skill ツール）からの呼び出しにも使われ、skillDetail は /skills 等の詳細表示用。
      return skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        modelDescription: skill.description,
        kind: CommandKind.SKILL,
        source: 'bundled-skill' as const,
        sourceLabel: t('Skill'),
        userInvocable: skill.userInvocable ?? true,
        modelInvocable: !skill.disableModelInvocation,
        argumentHint: skill.argumentHint,
        whenToUse: skill.whenToUse,
        skillDetail: {
          name: skill.name,
          description: skill.description,
          body: skill.body,
          level: skill.level,
        },
        // 【補足】コマンド実行時の処理。手順:
        // 1. ターン固定のスキルスナップショット（getTurnSkillSnapshot: AsyncLocalStorage 経由）があれば
        //    そちらの定義を優先する（ロード後にスキルファイルが変わっても、そのターンの内容で一貫させる）。
        // 2. ユーザー呼び出し不可・実行サンドボックス有効・スキル無効化のいずれかならエラーメッセージを返す。
        // 3. 副作用（allowedTools・フック）を適用 → 本文のテンプレート変数を置換 → 引数をファイルに記録。
        // 4. `submit_prompt` を返し、呼び出し側（slashCommandProcessor）がそれを LLM へ送信する。
        action: async (context, _args): Promise<SlashCommandActionReturn> => {
          const selected =
            getTurnSkillSnapshot()?.skills.find(
              (candidate) => candidate.name === skill.name,
            ) ?? skill;
          if (selected.userInvocable === false) {
            return {
              type: 'message',
              messageType: 'error',
              content: `Skill "${selected.name}" is unavailable in this turn.`,
            };
          }
          if (this.config?.getShellExecutionSandbox?.()) {
            return {
              type: 'message',
              messageType: 'error',
              content:
                'Skill commands are not yet supported with tools.executionSandbox.',
            };
          }
          // Re-check enabledness here, not just in the load-time filter above:
          // `skills.disabled` can change after the command registry was built,
          // and a stale command must not install a disabled skill's side
          // effects. `SkillCommandLoader` refuses the same way.
          //
          // 日本語
          // 有効かどうかは上の読み込み時フィルタだけでなく、ここでも再確認する。`skills.disabled` は
          // コマンドレジストリ構築後に変わり得るため、古いコマンドが無効化済みスキルの副作用を
          // インストールしてはならない。`SkillCommandLoader` も同様に拒否する。
          if (
            this.config &&
            !this.config.isSkillEnabled(getSkillSource(selected))
          ) {
            return {
              type: 'message',
              messageType: 'error',
              content: `Skill "${skill.name}" is disabled.`,
            };
          }
          // Apply the skill's declared side effects — allowedTools and
          // frontmatter hooks — before its body is submitted, matching the
          // Skill tool's model-invocation path (#11067).
          //
          // 日本語
          // 本文を送信する前に、スキルが宣言した副作用（allowedTools と frontmatter のフック）を適用する。
          // これは Skill ツールによるモデル呼び出し経路と同じ挙動に揃えるため（#11067）。
          await applySkillSideEffects(this.config, selected);

          // Resolve template variables in skill body
          // スキル本文中のテンプレート変数を解決する
          // 【補足】置換は同梱スキル（level === 'bundled'）のときだけ。ユーザー作成スキルの本文は書き換えない。
          let body = selected.body;
          const modelId = this.config?.getModel()?.trim() || '';
          const cliVersion = this.config?.getCliVersion()?.trim() || 'unknown';
          if (selected.level === 'bundled') {
            body = body.replaceAll('{{cliVersion}}', cliVersion);
          }
          if (
            selected.level === 'bundled' &&
            (body.includes('{{model}}') || body.includes('YOUR_MODEL_ID'))
          ) {
            body = body.replaceAll('{{model}}', modelId);
            body = body.replaceAll('YOUR_MODEL_ID', modelId);
            // Prepend model identity as a top-level declaration so the LLM
            // cannot miss it even if it doesn't copy the template exactly.
            // LLM がテンプレートを正確に写さなかった場合でも見落とさないよう、モデル識別子を
            // 最上位の宣言として本文の先頭に付ける。
            if (modelId) {
              body = `YOUR_MODEL_ID="${modelId}"\n\n${body}`;
            }
          }

          const skillPrompt = buildSkillLlmContent(
            dirname(selected.filePath),
            body,
          );

          // Write the arguments down before the model gets a say in them. A
          // skill that needs them as data used to ask the model to copy them
          // into a file, and `/review 6771` was duly copied as `--effort high`
          // — an example lifted out of the skill's own docs. The parser then did
          // its job perfectly on the wrong input, reviewed the local working
          // tree instead of the pull request, found it clean, and reported
          // "no changes to review".
          //
          // 日本語
          // 引数はモデルが手を加える前に（コード側で）ファイルへ書き出す。以前は、引数をデータとして必要とする
          // スキルがモデルにファイルへの書き写しを頼んでいたが、`/review 6771` が `--effort high`
          // （スキル自身のドキュメントにあった例）として書き写されてしまった。パーサーは誤った入力に対して
          // 完璧に仕事をし、プルリクエストではなくローカルの作業ツリーをレビューし、変更なしと判断して
          // 「レビューする変更はありません」と報告した。
          // 【補足】writeSkillArgs() は skill-args-file.ts にあり、セッション単位の一時ファイル
          // （.qwen/tmp 配下）に生の引数を書く。成功すればそのパスと引数を説明する注記をプロンプト末尾に付ける。
          const rawArgs = context.invocation?.args ?? '';
          let content;
          if (rawArgs) {
            content = appendToLastTextPart(
              [{ text: skillPrompt }],
              context.invocation!.raw +
                (writeSkillArgs(skill.name, rawArgs)
                  ? skillArgsNote(skillArgsPath(skill.name), rawArgs)
                  : ''),
            );
          } else {
            // A bare invocation records no arguments — and must erase any record
            // an earlier argument-bearing run left, or that run's posting
            // authority is inherited by this one. If the erase FAILS, the stale
            // record is still on disk and `submit` will still trust it, so the
            // skill is told: silence here would let a `/review 6771 --comment`
            // from earlier in the session authorise this bare run's post.
            //
            // 日本語
            // 引数なしの呼び出しは引数を記録しない。さらに、以前の引数付き実行が残した記録を必ず消さなければ
            // ならない。消さないと、その実行の投稿権限（posting authority）を今回の実行が引き継いでしまう。
            // 削除に「失敗」した場合は古い記録がディスクに残り、`submit` はそれを信用してしまうので、
            // スキルに警告を伝える。ここで黙っていると、セッション前半の `/review 6771 --comment` が
            // 今回の引数なし実行による投稿を許可してしまう。
            content = [{ text: skillPrompt }];
            if (!clearSkillArgs(skill.name)) {
              content = appendToLastTextPart(content, staleArgsWarning());
            }
          }

          return {
            type: 'submit_prompt',
            content,
          };
        },
      }));
    } catch (error) {
      debugLogger.error('Failed to load bundled skills:', error);
      return [];
    }
  }
}
