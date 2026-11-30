import { describe, expect, it } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../../../src/core/persistence/sqlite.js';
import type { DerivationCategory } from '../../../../src/modules/derivation/derivation.service.js';
import { SqliteNotificationCandidateRepository } from '../../../../src/modules/notification/repository/sqlite-notification-candidate.repository.js';

/**
 * The publication queue, against real migrated SQLite.
 *
 * These cases pin the two decisions the query makes — anti-join on the ledger and
 * `created_at` ordering — because a run that gets them wrong either re-sends an old
 * article or starves today's.
 */

let insertedOrder = 0;

function article(database: SqliteDatabase, id: string, url = `https://example.com/${id}`): void {
  insertedOrder += 1;
  database.query((connection) => {
    connection.all(
      `INSERT INTO articles
         (id, title, url, canonical_url, published_at_is_estimated, fetched_at, inserted_order)
       VALUES (?, ?, ?, ?, 0, '2026-01-01T00:00:00Z', ?)`,
      [id, `Title ${id}`, url, url, insertedOrder],
    );
  });
}

function derived(
  database: SqliteDatabase,
  id: string,
  createdAt: string,
  options: { updatedAt?: string; category?: DerivationCategory | null } = {},
): void {
  database.query((connection) => {
    connection.all(
      `INSERT INTO article_derived
         (article_id, title_zh, summary_zh, category, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        id,
        `標題 ${id}`,
        `摘要 ${id}`,
        options.category === undefined ? '財經' : options.category,
        createdAt,
        options.updatedAt ?? createdAt,
      ],
    );
  });
}

function delivery(database: SqliteDatabase, id: string, status: 'sent' | 'failed'): void {
  database.query((connection) => {
    connection.all(
      `INSERT INTO notification_delivery (article_id, message_id, status, created_at)
       VALUES (?, 1, ?, '2026-01-02T00:00:00Z')`,
      [id, status],
    );
  });
}

function withDatabase<T>(
  seed: (database: SqliteDatabase) => void,
  read: (database: SqliteDatabase) => T,
): T {
  const database = openDatabase({ path: ':memory:' });
  try {
    seed(database);
    return read(database);
  } finally {
    database.close();
  }
}

async function listUnsent(
  seed: (database: SqliteDatabase) => void,
  limit: number,
  category?: DerivationCategory,
): Promise<readonly string[]> {
  const rows = await withDatabase(seed, (database) =>
    new SqliteNotificationCandidateRepository(database).listUnsent(limit, category),
  );
  return rows.map((row) => row.articleId);
}

describe('notification candidate queue — selection', () => {
  it('returns unpublished derivations, newest created_at first', async () => {
    const ids = await listUnsent((database) => {
      for (const id of ['a1', 'a2', 'a3']) article(database, id);
      derived(database, 'a1', '2026-02-01T00:00:00.000Z');
      derived(database, 'a3', '2026-04-01T00:00:00.000Z');
      derived(database, 'a2', '2026-03-01T00:00:00.000Z');
    }, 10);

    expect(ids).toEqual(['a3', 'a2', 'a1']);
  });

  it('excludes an article that already has a successful delivery', async () => {
    const ids = await listUnsent((database) => {
      for (const id of ['a1', 'a2']) article(database, id);
      derived(database, 'a1', '2026-02-01T00:00:00.000Z');
      derived(database, 'a2', '2026-03-01T00:00:00.000Z');
      delivery(database, 'a1', 'sent');
    }, 10);

    expect(ids).toEqual(['a2']);
  });

  it('keeps an article whose only delivery row records a failure', async () => {
    const ids = await listUnsent((database) => {
      article(database, 'a1');
      derived(database, 'a1', '2026-02-01T00:00:00.000Z');
      delivery(database, 'a1', 'failed');
    }, 10);

    expect(ids).toEqual(['a1']);
  });

  it('orders by created_at even when a re-derivation refreshed updated_at', async () => {
    const ids = await listUnsent((database) => {
      for (const id of ['old', 'new']) article(database, id);
      derived(database, 'old', '2026-02-01T00:00:00.000Z', {
        updatedAt: '2026-09-01T00:00:00.000Z',
      });
      derived(database, 'new', '2026-03-01T00:00:00.000Z');
    }, 10);

    expect(ids).toEqual(['new', 'old']);
  });

  it('caps the queue at the limit', async () => {
    const ids = await listUnsent((database) => {
      for (const [index, id] of ['a1', 'a2', 'a3', 'a4'].entries()) {
        article(database, id);
        derived(database, id, `2026-0${index + 1}-01T00:00:00.000Z`);
      }
    }, 3);

    expect(ids).toEqual(['a4', 'a3', 'a2']);
  });

  it('drops a derivation whose article row is gone', async () => {
    const ids = await listUnsent((database) => {
      article(database, 'a1');
      derived(database, 'a1', '2026-02-01T00:00:00.000Z');
      derived(database, 'orphan', '2026-03-01T00:00:00.000Z');
    }, 10);

    expect(ids).toEqual(['a1']);
  });

  it('carries the stored link and the derivation time', async () => {
    const rows = await withDatabase(
      (database) => {
        article(database, 'a1', 'https://example.com/one');
        derived(database, 'a1', '2026-02-01T00:00:00.000Z');
      },
      (database) => new SqliteNotificationCandidateRepository(database).listUnsent(10),
    );

    expect(rows).toEqual([
      {
        articleId: 'a1',
        titleZh: '標題 a1',
        summaryZh: '摘要 a1',
        at: '2026-02-01T00:00:00.000Z',
        sourceUrl: 'https://example.com/one',
      },
    ]);
  });
});

describe('notification candidate queue — category filter', () => {
  it('returns only the named category', async () => {
    const ids = await listUnsent(
      (database) => {
        for (const id of ['a1', 'a2', 'a3']) article(database, id);
        derived(database, 'a1', '2026-02-01T00:00:00.000Z', { category: '財經' });
        derived(database, 'a2', '2026-03-01T00:00:00.000Z', { category: '科技' });
        derived(database, 'a3', '2026-04-01T00:00:00.000Z', { category: '財經' });
      },
      10,
      '財經',
    );

    expect(ids).toEqual(['a3', 'a1']);
  });

  it('never returns an unclassified record when a category is named', async () => {
    const ids = await listUnsent(
      (database) => {
        article(database, 'a1');
        derived(database, 'a1', '2026-02-01T00:00:00.000Z', { category: null });
      },
      10,
      '財經',
    );

    expect(ids).toEqual([]);
  });

  it('returns an unclassified record when no category is named', async () => {
    const ids = await listUnsent((database) => {
      article(database, 'a1');
      derived(database, 'a1', '2026-02-01T00:00:00.000Z', { category: null });
    }, 10);

    expect(ids).toEqual(['a1']);
  });
});
