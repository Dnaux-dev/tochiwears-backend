/**
 * Tochiwears — URL slugs
 * "Black Leather Belt (2024)" → "black-leather-belt-2024"; made unique with -2, -3…
 */

import { like, or, eq } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';
import { db, type DbExecutor } from '@/db';

export function slugify(text: string): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // é → e
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/, '');
  return slug || 'item';
}

/** First free slug among base, base-2, base-3… (soft-deleted rows still count). */
export async function uniqueSlug(
  name: string,
  table: PgTable,
  column: AnyPgColumn,
  executor: DbExecutor = db,
): Promise<string> {
  const base = slugify(name);
  const rows = (await executor
    .select({ slug: column })
    .from(table)
    .where(or(eq(column, base), like(column, `${base}-%`)))) as { slug: string }[];
  const taken = new Set(rows.map((r) => r.slug));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  }
}
