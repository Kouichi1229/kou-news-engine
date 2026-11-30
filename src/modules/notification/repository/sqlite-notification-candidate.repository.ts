import type { SqliteDatabase } from '../../../core/persistence/sqlite.js';
import type { DerivationCategory } from '../../derivation/derivation.service.js';

/** One derived article that has never been announced. */
export interface NotificationCandidate {
  readonly articleId: string;
  readonly titleZh: string;
  readonly summaryZh: string;
  readonly at: string;
  readonly sourceUrl: string;
}

/**
 * The rows a notification run may publish, already filtered and ordered by SQL.
 *
 * The anti-join is the point: an article that already has a successful
 * `notification_delivery` row is never a candidate, so a run cannot spend its
 * budget on an article it would only skip. `status = 'sent'` matches the ledger's
 * own definition of published — a row recording a failure stays eligible, which is
 * what makes a failed send retryable.
 *
 * The join on `articles` drops a derivation whose source row was purged: the
 * message links to the stored original, and `article_derived` holds no URL, so
 * such a row could never be formatted.
 *
 * Ordering is `created_at` — when the summary was first produced — not
 * `updated_at`: re-deriving an old article refreshes `updated_at`, and letting
 * that move it to the front of the queue is how a stale article ends up
 * occupying a slot that belongs to today's news.
 */
const BASE_SQL = `SELECT d.article_id, d.title_zh, d.summary_zh, d.created_at, a.url
    FROM article_derived AS d
    JOIN articles AS a ON a.id = d.article_id
    LEFT JOIN notification_delivery AS n
           ON n.article_id = d.article_id AND n.status = 'sent'
   WHERE n.article_id IS NULL`;

const UNSENT_SQL = `${BASE_SQL}
   ORDER BY d.created_at DESC, d.article_id ASC
   LIMIT ?`;

/** `category = ?` never matches a NULL row, so an unclassified record is only ever
 * eligible for a run with no category filter. */
const UNSENT_BY_CATEGORY_SQL = `${BASE_SQL}
     AND d.category = ?
   ORDER BY d.created_at DESC, d.article_id ASC
   LIMIT ?`;

/** The publication queue: derived articles with no successful delivery. */
export class SqliteNotificationCandidateRepository {
  private readonly database: SqliteDatabase;

  constructor(database: SqliteDatabase) {
    this.database = database;
  }

  /** The newest `limit` unpublished derivations, optionally of one category. */
  async listUnsent(
    limit: number,
    category?: DerivationCategory,
  ): Promise<readonly NotificationCandidate[]> {
    const rows = this.database.query((connection) =>
      category === undefined
        ? connection.all(UNSENT_SQL, [limit])
        : connection.all(UNSENT_BY_CATEGORY_SQL, [category, limit]),
    ) as Array<{
      article_id: string;
      title_zh: string;
      summary_zh: string;
      created_at: string;
      url: string;
    }>;

    return rows.map((row) => ({
      articleId: row.article_id,
      titleZh: row.title_zh,
      summaryZh: row.summary_zh,
      at: row.created_at,
      sourceUrl: row.url,
    }));
  }
}
