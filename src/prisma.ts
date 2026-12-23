/**
 * Adapters that let `outbox.send(email, { tx })` run inside a Prisma transaction. They describe the
 * few Prisma methods they call, so this library needs no dependency on Prisma.
 */
import type { Queryable } from './types.ts';

/** The `tx` of `prisma.$transaction(async (tx) => ...)`. Tested with Prisma 7. */
export interface Prisma7Transaction {
  $queryRawUnsafe(sql: string, ...values: any[]): PromiseLike<unknown>;
}

export function fromPrisma7(tx: Prisma7Transaction): Queryable {
  return {
    // "Unsafe" only means that the SQL is a string. The values are still sent separately from it.
    query: async (sql, params = []) => ({ rows: (await tx.$queryRawUnsafe(sql, ...params)) as any[] }),
  };
}

/** The `tx` of `db.transaction(async (tx) => ...)` from `@prisma/orm-postgres`. Tested with Prisma 8. */
export interface Prisma8Transaction {
  raw: {
    sql(strings: TemplateStringsArray, ...values: any[]): { returnsRow(columns: any): { build(): any } };
  };
  query(plan: any): PromiseLike<Iterable<unknown>>;
}

export function fromPrisma8(tx: Prisma8Transaction): Queryable {
  return {
    async query(sql, params = []) {
      // Prisma 8 takes raw SQL only as a tagged template, so cut the SQL at $1, $2 and so on.
      const strings = [''];
      const values: unknown[] = [];
      sql.split(/\$(\d+)/).forEach((part, i) => {
        if (i % 2 === 0) {
          strings[strings.length - 1] += part;
        } else if (params[Number(part) - 1] === null) {
          strings[strings.length - 1] += 'NULL'; // null is not accepted as a template value
        } else {
          values.push(params[Number(part) - 1]);
          strings.push('');
        }
      });
      const template = Object.assign([...strings], { raw: strings }) as unknown as TemplateStringsArray;
      // Every query that can run in your transaction returns one JSON column named "email".
      const plan = tx.raw.sql(template, ...values).returnsRow({ email: 'pg/jsonb@1' }).build();
      return { rows: [...(await tx.query(plan))] };
    },
  };
}
