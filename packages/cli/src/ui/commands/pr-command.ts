/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/pr` の定義。
// 現在のセッションに GitHub プルリクエスト（PR）を手動で紐付ける（binding）。
// - `/pr`（引数なし）: このセッションに紐付いた PR の一覧を表示
// - `/pr <番号>` / `/pr <URL>`: gh CLI で PR を解決し、`<chatsDir>/<sessionId>.pr.json` サイドカーに記録
// 永続化は packages/core/src/services/session-pr-service.ts、gh の呼び出しは
// packages/core/src/utils/github-prs.ts が担当する。通常はシェルツールが `gh pr create` を検出して
// 自動で紐付けるが、それで拾えないケースを補うための手動経路。
// 登録先: packages/cli/src/services/BuiltinCommandLoader.ts
import {
  isValidSessionPrUrl,
  readSessionPrsDetailed,
  upsertSessionPrs,
  type SessionPrState,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  fetchPullRequestByReference,
  pullRequestViewUrl,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { t } from '../../i18n/index.js';
import { CommandKind, type SlashCommand } from './types.js';

// Mirrors the backfill's number bound: PR 0 does not exist and leading
// zeros keep number→url round-trips unambiguous.
// バックフィル（一括補完）処理の番号の範囲に合わせている: PR 0 は存在せず、先頭ゼロを許さないことで
// 番号 → URL の往復変換が曖昧にならないようにする。
// 【補足】1〜9 桁の正の整数（先頭が 1〜9）だけに一致する。
const BARE_PR_NUMBER_PATTERN = /^[1-9]\d{0,8}$/;

// Archive resolution shared by the listing and binding paths. A location
// that cannot be resolved — a rejected head read, or an active/archived
// conflict — is reported as 'unresolved': list mode must not turn it into an
// authoritative "No PRs bound" (the archive transition may have moved the
// sidecar), while the bind path keeps the active default, where writing to a
// resurrected active sidecar mirrors the shell post-hook and is recoverable.
// An absent head (undefined) is a session with no transcript yet and defaults
// to active.
//
// 日本語
// 一覧表示と紐付けの両方の経路で共有する、アーカイブ状態の解決。場所を解決できない場合（先頭の読み取りが拒否された、
// または active と archived の衝突）は 'unresolved' として報告する: 一覧モードはそれを権威ある「PR は紐付いていない」に
// 変えてはならない（アーカイブへの移行でサイドカーが移動している可能性がある）。一方、紐付けの経路は既定の active を維持する。
// 復活した active 側のサイドカーに書き込むことはシェルの後処理フックと同じ動作であり、後から回復可能だからである。
// 先頭が存在しない（undefined）のは、まだトランスクリプトが無いセッションであり、active を既定とする。
// 【補足】セッションの記録（トランスクリプト）は active / archived の 2 か所のどちらかに置かれ、
// PR サイドカーもそれに合わせて移動するため、読み書きの前にどちらにあるかを確認する必要がある。
async function resolveArchiveState(
  sessionService: {
    getSessionLocation(id: string): Promise<string | undefined>;
  },
  sessionId: string,
): Promise<'active' | 'archived' | 'unresolved'> {
  try {
    const location = await sessionService.getSessionLocation(sessionId);
    if (location === 'archived') return 'archived';
    if (location === 'conflict') return 'unresolved';
    return 'active';
  } catch {
    return 'unresolved';
  }
}

/**
 * Manual PR binding for the cases the automatic paths deliberately miss
 * (an internal-`cd` create, a taken-over PR, a background run). Explicit
 * user intent is the authority — the same level as the REST metadata
 * PATCH — so gh resolves the canonical url/state but never gates the
 * binding: a full URL survives a gh failure without state, and the
 * daemon's refresh sweep resolves it later.
 *
 * 日本語
 * 自動の紐付け経路が意図的に拾わないケース（内部で `cd` してから作成した PR、他人から引き継いだ PR、
 * バックグラウンド実行）のための手動の PR 紐付け。ユーザーの明示的な意図が権威であり（REST のメタデータ PATCH と
 * 同じ扱い）、gh は正規の URL と状態を解決するが、紐付けの可否を左右することはない: 完全な URL なら gh が失敗しても
 * 状態なしで紐付けが残り、後でデーモンの定期更新（refresh sweep）が状態を解決する。
 */
export const prCommand: SlashCommand = {
  name: 'pr',
  get description() {
    return t('Bind a GitHub pull request to this session');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  // Optional: bare /pr lists the session's bindings.
  // 引数は省略可能: 引数なしの /pr はこのセッションの紐付け一覧を表示する。
  argumentHint: '[number | url]',
  action: async (context, args) => {
    const config = context.services.config;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }
    const sessionService = config.getSessionService();
    const sessionId = config.getSessionId();
    const input = args.trim();

    if (!input) {
      const archiveState = await resolveArchiveState(sessionService, sessionId);
      const usage = t('Usage: /pr <number | url>');
      // A failed or corrupt read is not an authoritative "no bindings":
      // collapsing it into the empty-list message would tell the user
      // their bindings were never recorded.
      // 読み取りの失敗や破損は、権威ある「紐付けなし」ではない: それを空一覧のメッセージにまとめてしまうと、
      // 紐付けが一度も記録されていないとユーザーに伝えることになる。
      // 【補足】`as const` を付けて、type / messageType をリテラル型に固定している
      // （付けないと string 型に広がり、MessageActionReturn として返せない）。
      const unreadable = {
        type: 'message',
        messageType: 'error',
        content: `${t('Could not read the PR bindings for this session.')}\n${usage}`,
      } as const;
      // An unresolved archive location is not an authoritative "no bindings".
      // アーカイブの場所を解決できないことは、権威ある「紐付けなし」ではない。
      if (archiveState === 'unresolved') return unreadable;
      try {
        const result = await readSessionPrsDetailed(
          sessionService.getPrSessionPathForArchiveState(
            sessionId,
            archiveState,
          ),
        );
        if (result.status === 'invalid') return unreadable;
        const content =
          result.status === 'ok' && result.prs.length > 0
            ? `${t('Bound PRs: {{list}}', {
                list: result.prs
                  .map(
                    (pr) => `#${pr.number}${pr.state ? ` (${pr.state})` : ''}`,
                  )
                  .join(', '),
              })}\n${usage}`
            : `${t('No PRs bound to this session.')}\n${usage}`;
        return { type: 'message', messageType: 'info', content };
      } catch {
        return unreadable;
      }
    }

    let number: number;
    let inputUrl: string | undefined;
    const invalidReference = {
      type: 'message',
      messageType: 'error',
      content: t('Invalid PR reference. Usage: /pr <number | url>'),
    } as const;
    // 【補足】入力の解釈: 素の番号ならそのまま、そうでなければ parsePRReference() で URL 等から番号を取り出す。
    // URL の場合はさらに pullRequestViewUrl() で正規形（`<scheme>://<host>/<owner>/<repo>/pull/<N>`）に作り直す
    // （ユーザー名・パスワード部分やクエリは捨てられる）。
    if (BARE_PR_NUMBER_PATTERN.test(input)) {
      number = Number(input);
    } else {
      const parsed = GitWorktreeService.parsePRReference(input);
      if (parsed === null) return invalidReference;
      number = parsed;
      if (/^https?:\/\//i.test(input)) {
        // Fail closed when the spelling cannot be canonicalized: the looser
        // parsePRReference match accepts /PULL/ and percent-encoded owners
        // that pullRequestViewUrl rejects, and forwarding the raw input would
        // hand gh — and, on a gh failure, the sidecar, the reply text and the
        // catalog notification — a URL that may carry credentials. Never fall
        // back to the raw input.
        //
        // 日本語
        // 表記を正規化できない場合は安全側に倒して失敗させる（fail closed）: より緩い parsePRReference の一致は、
        // pullRequestViewUrl が拒否する /PULL/ やパーセントエンコードされたオーナー名も受け付けてしまう。
        // 生の入力をそのまま渡すと、gh に — さらに gh が失敗した場合はサイドカー、返信テキスト、カタログ通知にも —
        // 認証情報を含みうる URL（例: https://user:token@github.com/...）を渡すことになる。生の入力には決してフォールバックしない。
        const canonical = pullRequestViewUrl(input);
        if (canonical === undefined) return invalidReference;
        inputUrl = canonical;
      }
    }

    const resolved = await fetchPullRequestByReference(
      config.getTargetDir(),
      // inputUrl is already the rebuilt canonical URL, so no /files, query,
      // or credential-bearing spelling reaches the child argv or its logs.
      // inputUrl は作り直した正規の URL なので、/files やクエリ、認証情報を含む表記が
      // 子プロセス（gh）の引数やそのログに届くことはない。
      inputUrl ?? String(number),
    );
    // 【補足】紐付け内容の決定:
    //   1. gh で PR を解決できた → gh が返した番号・URL・状態（open/merged 等）を使う
    //   2. gh は失敗したが正規の URL が入力された → 状態なしで URL から紐付ける（後でデーモンが状態を補完）
    //   3. それ以外（番号だけで gh が失敗）→ エラー
    let binding: { number: number; url: string; state?: SessionPrState };
    if (resolved.status === 'pr') {
      binding = {
        number: resolved.number,
        url: resolved.url,
        state: resolved.state,
      };
    } else if (inputUrl && isValidSessionPrUrl(inputUrl)) {
      // inputUrl is already the canonical /pull/<N> spelling, so a later
      // re-bind of the same PR matches the same sidecar key. The number must
      // come from that same canonical URL, not the raw parse: a dot-segment
      // spelling (/pull/5/../6) normalizes to /pull/6, and the raw matcher's
      // 5 would otherwise name a different PR than the stored url. The
      // /pull/<N> shape pullRequestViewUrl guarantees makes this parse total.
      //
      // 日本語
      // inputUrl はすでに正規の /pull/<N> 表記なので、後で同じ PR を再度紐付けても同じサイドカーのキーに一致する。
      // 番号は生の解析結果ではなく、その同じ正規 URL から取らなければならない: ドットセグメントを含む表記（/pull/5/../6）は
      // /pull/6 に正規化されるため、生のマッチャーの 5 を使うと保存された URL とは別の PR を指してしまう。
      // pullRequestViewUrl が /pull/<N> の形を保証しているので、この解析は必ず成功する（そのため `!` で非 null を断言している）。
      binding = {
        number: GitWorktreeService.parsePRReference(inputUrl)!,
        url: inputUrl,
      };
    } else {
      // Environmental failures (gh missing, timeout) get their own message:
      // advising a PR-specific remedy for them sends the user hunting for
      // an access problem that does not exist.
      // 環境起因の失敗（gh が無い、タイムアウト）には専用のメッセージを出す: それに PR 固有の対処を勧めると、
      // ユーザーは存在しないアクセス権の問題を探し回ることになる。
      return {
        type: 'message',
        messageType: 'error',
        content:
          resolved.reason === 'failed'
            ? t(
                'Could not resolve PR #{{number}} via gh. Pass the full PR URL instead.',
                { number: String(number) },
              )
            : t(
                'GitHub CLI (gh) is unavailable or timed out. Pass the full PR URL to bind without it.',
              ),
      };
    }

    try {
      // Re-resolve the archive location immediately before the locked
      // mutation, mirroring the shell binder: an archive transition must
      // not strand the binding on a resurrected active sidecar.
      // ロックを取って更新する直前にアーカイブの場所を解決し直す（シェル側の紐付け処理と同じ）:
      // アーカイブへの移行によって、紐付けが復活した active 側のサイドカーに取り残されてはならない。
      // 【補足】gh の呼び出しには時間がかかるため、その間にセッションがアーカイブされた可能性に備えて再確認する。
      const archiveState = await resolveArchiveState(sessionService, sessionId);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        sessionId,
        // The bind path keeps the active default when the location could not
        // be resolved (mirrors the shell post-hook; recoverable).
        // 場所を解決できない場合、紐付けの経路は既定の active を維持する（シェルの後処理フックと同じで、回復可能）。
        archiveState === 'unresolved' ? 'active' : archiveState,
      );
      // 【補足】upsertSessionPrs はファイルロックを取ってサイドカーを更新し、
      // 新規追加した番号（added）と既に紐付いていた番号（alreadyBound）を返す。
      const applied = await upsertSessionPrs(prPath, [
        { ...binding, source: 'create' },
      ]);
      // Announce any applied write — a newly added binding OR an already-bound
      // re-bind, which may have repaired a stale state in place. Without the
      // already-bound arm a live client keeps rendering the stale badge.
      // 書き込みが適用されたら通知する — 新しく追加された紐付けだけでなく、既に紐付いていた PR の再紐付けも含む
      // （古い状態をその場で修復した可能性がある）。既に紐付いていた場合を含めないと、
      // 接続中のクライアントは古いバッジを表示し続けてしまう。
      if (
        applied.added.includes(binding.number) ||
        applied.alreadyBound.includes(binding.number)
      ) {
        try {
          sessionService.emitSessionPrBound(sessionId, {
            number: binding.number,
            url: binding.url,
          });
        } catch {
          // Best-effort notification: the binding is already persisted; a
          // catalog-mark failure must not read as a bind failure (mirrors
          // the shell binder). The next catalog refresh picks it up.
          // ベストエフォートの通知: 紐付けはすでに永続化されているので、カタログへの印付けの失敗を
          // 紐付けの失敗と読ませてはならない（シェル側の紐付け処理と同じ）。次回のカタログ更新で反映される。
        }
      }
      if (applied.added.includes(binding.number)) {
        // The URL is part of the message: a bare number resolves in the
        // session's target-directory repository, so printing only the
        // number would hide a wrong-repository bind (there is no unbind).
        // URL もメッセージに含める: 素の番号はセッションのターゲットディレクトリのリポジトリで解決されるので、
        // 番号だけを表示すると、誤ったリポジトリへの紐付けに気づけない（紐付けを解除する手段は無い）。
        return {
          type: 'message',
          messageType: 'info',
          content: t('Bound PR #{{number}} to this session: {{url}}', {
            number: String(binding.number),
            url: binding.url,
          }),
        };
      }
      if (applied.alreadyBound.includes(binding.number)) {
        return {
          type: 'message',
          messageType: 'info',
          content: t(
            'PR #{{number}} is already bound to this session: {{url}}',
            {
              number: String(binding.number),
              url: binding.url,
            },
          ),
        };
      }
      return {
        type: 'message',
        messageType: 'error',
        content: t('Failed to bind PR #{{number}}.', {
          number: String(binding.number),
        }),
      };
    } catch (error) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Failed to bind PR #{{number}}: {{message}}', {
          number: String(binding.number),
          message: error instanceof Error ? error.message : String(error),
        }),
      };
    }
  },
};
