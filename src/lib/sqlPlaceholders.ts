/** SQLite `?` 스타일 SQL을 PostgreSQL numbered placeholder 로 변환 (params 순서 동일). */
export function sqliteParamsToPg(sql: string, params: unknown[]): { text: string; values: unknown[] } {
  const parts = sql.split('?');
  if (parts.length - 1 !== params.length) {
    throw new Error(
      `SQL placeholder mismatch: expected ${parts.length - 1} params, got ${params.length}. Preview: ${sql.slice(0, 240)}`
    );
  }
  let text = parts[0] ?? '';
  for (let i = 0; i < params.length; i++) {
    text += `$${i + 1}` + (parts[i + 1] ?? '');
  }
  return { text, values: params };
}

/** ORDER BY 등 SQLite 전용 구문을 PostgreSQL에 맞게 치환 */
export function sqliteDialectToPg(sql: string): string {
  return sql
    .replace(/merged_tasks\.name COLLATE NOCASE ASC/gi, 'LOWER(merged_tasks.name) ASC')
    .replace(/\bname COLLATE NOCASE ASC/gi, 'LOWER(name) ASC');
}
