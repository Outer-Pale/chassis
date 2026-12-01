declare const sql: { raw(text: string): unknown };

export const fragment = sql.raw("select 1");
