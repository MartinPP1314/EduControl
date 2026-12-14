async function migrateSqliteUserRoleConstraint(db) {
  const usersTable = await db.get(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'"
  );
  if (!usersTable || /'apoderado'/i.test(usersTable.sql || '')) return false;

  await db.run('PRAGMA foreign_keys = OFF');
  let transactionStarted = false;
  try {
    await db.run('BEGIN IMMEDIATE');
    transactionStarted = true;
    await db.run('DROP TABLE IF EXISTS users_migration');
    await db.run(`
      CREATE TABLE users_migration (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rut TEXT UNIQUE NOT NULL,
        full_name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'profesor', 'estudiante', 'apoderado')),
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await db.run(`
      INSERT INTO users_migration (id, rut, full_name, email, password_hash, role, active, created_at)
      SELECT id, rut, full_name, email, password_hash, role, active, created_at
      FROM users
    `);
    await db.run('DROP TABLE users');
    await db.run('ALTER TABLE users_migration RENAME TO users');

    const violations = await db.all('PRAGMA foreign_key_check');
    if (violations.length) {
      throw new Error('La migración de roles produjo referencias foráneas inválidas.');
    }

    await db.run('COMMIT');
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) await db.run('ROLLBACK');
    throw error;
  } finally {
    await db.run('PRAGMA foreign_keys = ON');
  }

  return true;
}

async function migratePostgresUserRoleConstraint(pool) {
  await pool.query(`
    DO $migration$
    BEGIN
      IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid = 'users'::regclass
          AND conname = 'users_role_check'
          AND POSITION('apoderado' IN pg_get_constraintdef(oid)) > 0
      ) THEN
        ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
        ALTER TABLE users
          ADD CONSTRAINT users_role_check
          CHECK (role IN ('admin', 'profesor', 'estudiante', 'apoderado'));
      END IF;
    END
    $migration$;
  `);
}

module.exports = { migratePostgresUserRoleConstraint, migrateSqliteUserRoleConstraint };
