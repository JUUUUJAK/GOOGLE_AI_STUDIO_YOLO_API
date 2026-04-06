export function isPostgresBackend(): boolean {
  return process.env.DB_BACKEND?.trim().toLowerCase() === 'postgres';
}

export function assertPostgresConfigured(): void {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error('DB_BACKEND=postgres requires DATABASE_URL');
  }
}
