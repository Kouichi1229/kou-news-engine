import { logger as defaultLogger } from '../core/logger.js';
import { openDatabase, type SqliteDatabase } from '../core/persistence/sqlite.js';
import type { DerivationCategory } from '../modules/derivation/derivation.service.js';
import type { NotificationCandidate } from '../modules/notification/repository/sqlite-notification-candidate.repository.js';
import { SqliteNotificationCandidateRepository } from '../modules/notification/repository/sqlite-notification-candidate.repository.js';
import { SqliteNotificationDeliveryRepository } from '../modules/notification/repository/sqlite-notification-delivery.repository.js';
import {
  createTelegramProvider,
  TelegramSendError,
  type TelegramTransport,
} from '../modules/notification/telegram.provider.js';

import { EXIT_FAILURE, EXIT_SUCCESS } from './exit-codes.js';

/**
 * How many articles one run may publish.
 *
 * A run is a digest, not a firehose: the queue is drained newest-first, so the cap
 * bounds a catch-up run to the three freshest summaries and leaves the rest for the
 * next tick. It is a ceiling, not a target — a run with one unpublished article
 * sends one message.
 */
export const NOTIFICATION_BATCH_LIMIT = 3;

/**
 * The rows this CLI publishes: unpublished derivations, newest summary first.
 *
 * Selection is one SQL statement — anti-join on the delivery ledger, join on
 * `articles` for the link, `ORDER BY created_at DESC` — rather than a page of
 * candidates walked in TypeScript. A published article is never fetched, so a run
 * cannot end in `skipped` merely because the newest row was announced yesterday;
 * it publishes the newest rows that were never announced at all.
 */
async function findUnsentArticles(
  database: SqliteDatabase,
  category: DerivationCategory | undefined,
): Promise<readonly NotificationCandidate[]> {
  return new SqliteNotificationCandidateRepository(database).listUnsent(
    NOTIFICATION_BATCH_LIMIT,
    category,
  );
}

export interface NotificationCliDependencies {
  /** Defaults to the production `openDatabase()` reading `env.DATABASE_PATH`. */
  openDatabase?: () => SqliteDatabase;
  /**
   * Publishes only the newest article of this category.
   *
   * Absent means no filter: the newest derived article of any category, as before.
   * The entry point validates the value, so an unknown label never reaches a run.
   */
  category?: DerivationCategory;
  /** Defaults to `env.TELEGRAM_BOT_TOKEN`, supplied by the entry point. */
  botToken?: string | undefined;
  /** Defaults to `env.TELEGRAM_CHAT_ID`, supplied by the entry point. */
  chatId?: string | undefined;
  /** Defaults to the real HTTP transport. A fake here is how tests avoid the network. */
  transport?: TelegramTransport;
  /** Defaults to the application logger. */
  logger?: Pick<typeof defaultLogger, 'info' | 'error'>;
  /** Where the outcome document is written. Defaults to `process.stdout`. */
  writeStdout?: (line: string) => void;
  /** Where the failure document is written. Defaults to `process.stderr`. */
  writeStderr?: (line: string) => void;
}

/** One article's outcome, as the end-of-run summary counts it. */
export interface NotificationRunResult {
  /** Absent only when the run failed before an article could be chosen. */
  readonly articleId: string | undefined;
  readonly outcome: 'sent' | 'skipped' | 'failed';
  /** Why it failed. Present exactly when `outcome` is `failed`. */
  readonly reason?: string;
}

/** The document written as the last line of every run. */
export interface NotificationRunSummary {
  readonly summary: { readonly sent: number; readonly skipped: number; readonly failed: number };
  readonly results: readonly NotificationRunResult[];
}

/** Counts the results. Exported so a test can assert the shape without a run. */
export function summarizeNotificationRun(
  results: readonly NotificationRunResult[],
): NotificationRunSummary {
  const counts = { sent: 0, skipped: 0, failed: 0 };
  for (const result of results) {
    counts[result.outcome] += 1;
  }
  return { summary: counts, results };
}

/**
 * Publishes the newest unpublished derivations, one message each, up to the cap.
 *
 * Selection is a single anti-join against `notification_delivery`
 * (`listUnsent`), ordered by `article_derived.created_at DESC`, capped at
 * `NOTIFICATION_BATCH_LIMIT`. A published article is therefore never fetched, and a
 * run cannot stall on the newest row merely because it went out yesterday: it
 * publishes the three freshest summaries nobody has seen yet.
 *
 * Delivery is recorded only after Telegram confirms a send, so a failed send leaves
 * no row behind and the next run picks the article up again. The per-article
 * `findSuccessful` check remains as a guard for two overlapping runs that read the
 * same candidate; it reports `skipped` and moves on rather than failing the run.
 *
 * ## Two failures that look alike and are not
 *
 * A send that Telegram refused and a send that succeeded but could not be
 * recorded are different facts, and the run reports them apart:
 *
 * - the send failed — nothing was delivered, nothing was written, the next run
 *   retries the same article (`reason` is the provider's own reason);
 * - the send succeeded but the record failed — the message exists in the chat and
 *   no row says so (`reason: 'delivery-not-recorded'`, with the `messageId` so an
 *   operator can reconcile). The run does not retry the write and does not claim
 *   success: the next run will announce the article again, which is the duplicate
 *   this ledger exists to prevent, and pretending otherwise would hide it.
 *
 * A refused article does not stop the batch: the remaining candidates are still
 * attempted, because each is independent and the refused one stays queued.
 *
 * An empty queue is a success, matching the other one-shot CLIs: nothing to publish
 * is the steady state, not a failure. An unreadable database or a missing credential
 * exits `1` with the reason in the document, so a supervisor never has to parse
 * prose; so does a run in which any article failed.
 *
 * ## The summary line
 *
 * The last line on stdout is always a summary of the run, whatever the outcome:
 *
 *   {"summary":{"sent":2,"skipped":0,"failed":1},"results":[...]}
 *
 * It exists so a scheduler can count runs without parsing the outcome documents,
 * which differ in shape per outcome. `results` carries the article id and, for a
 * failure, the reason — the two facts an operator needs to find the article again.
 * The summary is written to stdout even when the outcome document went to stderr,
 * because the summary is a statistic, not a failure.
 */
export async function runNotificationCli(
  dependencies: NotificationCliDependencies = {},
): Promise<number> {
  const log = dependencies.logger ?? defaultLogger;
  const writeStdout =
    dependencies.writeStdout ?? ((line: string): void => void process.stdout.write(`${line}\n`));
  const writeStderr =
    dependencies.writeStderr ?? ((line: string): void => void process.stderr.write(`${line}\n`));
  const open = dependencies.openDatabase ?? ((): SqliteDatabase => openDatabase());

  const results: NotificationRunResult[] = [];
  let database: SqliteDatabase | undefined;
  let articleId: string | undefined;

  try {
    database = open();
    const candidates = await findUnsentArticles(database, dependencies.category);

    if (candidates.length === 0) {
      writeStdout(JSON.stringify({ status: 'no-article' }));
      log.info('Notification run found no unpublished derived article to publish');
      return EXIT_SUCCESS;
    }

    articleId = candidates[0]?.articleId;
    const deliveries = new SqliteNotificationDeliveryRepository(database);

    // Checked once per run, before the first send: a missing token is a run-level
    // fault and must not be reported once per candidate.
    const provider = createTelegramProvider(
      { botToken: dependencies.botToken, chatId: dependencies.chatId },
      dependencies.transport,
    );

    let failed = false;

    for (const candidate of candidates) {
      articleId = candidate.articleId;

      // The query already excludes published articles. Two overlapping runs can
      // still read the same row, so the ledger has the final word on who sends it.
      const alreadySent = await deliveries.findSuccessful(candidate.articleId);
      if (alreadySent !== undefined) {
        writeStdout(
          JSON.stringify({
            status: 'skipped',
            articleId: candidate.articleId,
            messageId: alreadySent.messageId,
          }),
        );
        log.info('Notification run skipped an article another run had just published', {
          articleId: candidate.articleId,
          messageId: alreadySent.messageId,
        });
        results.push({ articleId: candidate.articleId, outcome: 'skipped' });
        continue;
      }

      let messageId: number;
      try {
        ({ messageId } = await provider.send(candidate));
      } catch (error) {
        // One article Telegram refuses must not starve the rest of the queue: the
        // row stays unpublished, so the next run retries it.
        const reason = error instanceof TelegramSendError ? error.reason : 'unexpected-error';
        const message = error instanceof Error ? error.message : String(error);
        writeStderr(
          JSON.stringify({
            status: 'failed',
            reason,
            articleId: candidate.articleId,
            error: message,
          }),
        );
        log.error('Notification run failed to publish an article', {
          articleId: candidate.articleId,
          reason,
          error: message,
        });
        results.push({ articleId: candidate.articleId, outcome: 'failed', reason });
        failed = true;
        continue;
      }

      // Written after the send, never before: a row is the record of a message
      // Telegram accepted, so a failed send cannot leave one behind.
      try {
        await deliveries.recordSent({
          articleId: candidate.articleId,
          messageId,
          createdAt: new Date().toISOString(),
        });
      } catch (error) {
        // The message is already in the chat. Reporting this as a failed send would
        // invite a retry that duplicates it, and reporting it as `sent` would claim
        // a record that does not exist. The message id is the only useful fact.
        const message = error instanceof Error ? error.message : String(error);
        writeStderr(
          JSON.stringify({
            status: 'failed',
            reason: 'delivery-not-recorded',
            articleId: candidate.articleId,
            messageId,
            error: message,
          }),
        );
        log.error('Notification was sent but its delivery record could not be written', {
          articleId: candidate.articleId,
          messageId,
          error: message,
        });
        results.push({
          articleId: candidate.articleId,
          outcome: 'failed',
          reason: 'delivery-not-recorded',
        });
        failed = true;
        continue;
      }

      writeStdout(JSON.stringify({ status: 'sent', articleId: candidate.articleId, messageId }));
      log.info('Notification run published one article', {
        articleId: candidate.articleId,
        messageId,
      });
      results.push({ articleId: candidate.articleId, outcome: 'sent' });
    }

    return failed ? EXIT_FAILURE : EXIT_SUCCESS;
  } catch (error) {
    const reason = error instanceof TelegramSendError ? error.reason : 'unexpected-error';
    const message = error instanceof Error ? error.message : String(error);
    writeStderr(JSON.stringify({ status: 'failed', reason, error: message }));
    log.error('Notification run failed', { reason, error: message });
    results.push({ articleId, outcome: 'failed', reason });
    return EXIT_FAILURE;
  } finally {
    if (database !== undefined) {
      try {
        database.close();
      } catch (closeError) {
        // The outcome above is already decided; teardown must not replace it.
        log.error('Notification database could not be closed', {
          error: closeError instanceof Error ? closeError.message : String(closeError),
        });
      }
    }
    writeStdout(JSON.stringify(summarizeNotificationRun(results)));
  }
}
