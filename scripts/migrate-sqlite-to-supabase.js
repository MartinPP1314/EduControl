const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const dotenv = require('dotenv');
const { createSupabasePool } = require('../database-pool');
const {
  migratePostgresUserRoleConstraint,
  migrateSqliteUserRoleConstraint
} = require('../schema-migrations');

dotenv.config({ path: path.join(__dirname, '..', '.env') });

const sqlitePath = path.join(__dirname, '..', 'data', 'educontrol.db');
const schemaPath = path.join(__dirname, '..', 'database-schema.sql');
const tables = {
  users: ['id', 'rut', 'full_name', 'email', 'password_hash', 'role', 'active', 'created_at'],
  students: ['id', 'rut', 'first_name', 'last_name', 'email', 'status', 'inscription_date', 'created_at'],
  guardian_students: [
    'id', 'guardian_user_id', 'student_id', 'relationship', 'active',
    'linked_by', 'linked_at', 'unlinked_by', 'unlinked_at'
  ],
  courses: ['id', 'name', 'level', 'academic_year', 'teacher_id', 'status', 'created_at'],
  enrollments: ['id', 'student_id', 'course_id', 'academic_year', 'status', 'enrolled_at'],
  attendance: ['id', 'student_id', 'course_id', 'attendance_date', 'status', 'observation', 'recorded_by', 'created_at', 'updated_at'],
  audit_log: ['id', 'user_id', 'entity_type', 'entity_id', 'action', 'details', 'created_at'],
  attendance_alerts: [
    'id', 'student_id', 'course_id', 'academic_year', 'alert_type', 'status',
    'attendance_percentage', 'consecutive_absences', 'streak_start_date', 'trigger_date',
    'condition_cleared_at', 'generated_at', 'updated_at', 'resolved_at', 'resolved_by', 'resolution_note'
  ]
};

function readRows(db, table) {
  return new Promise((resolve, reject) => {
    db.all(`SELECT * FROM ${table} ORDER BY id`, (error, rows) => {
      if (error) return reject(error);
      resolve(rows);
    });
  });
}

function closeSqlite(db) {
  return new Promise((resolve, reject) => {
    db.close((error) => error ? reject(error) : resolve());
  });
}

function sqliteAdapter(db) {
  return {
    get: (sql, params = []) => new Promise((resolve, reject) => {
      db.get(sql, params, (error, row) => error ? reject(error) : resolve(row));
    }),
    all: (sql, params = []) => new Promise((resolve, reject) => {
      db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows || []));
    }),
    run: (sql, params = []) => new Promise((resolve, reject) => {
      db.run(sql, params, function (error) {
        if (error) return reject(error);
        resolve({ id: this.lastID, changes: this.changes });
      });
    })
  };
}

async function migrate() {
  if (!process.env.DATABASE_URL) {
    throw new Error('Falta DATABASE_URL. Copia .env.example a .env y configura la cadena de Supabase.');
  }
  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`No se encontró la base de datos SQLite: ${sqlitePath}`);
  }

  const pool = createSupabasePool();
  const db = new sqlite3.Database(sqlitePath);
  let client;
  let transactionStarted = false;

  try {
    const sqliteSchema = fs.readFileSync(path.join(__dirname, '..', 'database-schema.sqlite.sql'), 'utf8');
    await new Promise((resolve, reject) => {
      db.exec(sqliteSchema, (error) => error ? reject(error) : resolve());
    });
    await migrateSqliteUserRoleConstraint(sqliteAdapter(db));

    client = await pool.connect();
    await pool.query(fs.readFileSync(schemaPath, 'utf8'));
    await migratePostgresUserRoleConstraint(pool);

    for (const table of Object.keys(tables)) {
      const result = await pool.query(`SELECT COUNT(*)::integer AS total FROM ${table}`);
      if (result.rows[0].total > 0) {
        throw new Error(`La tabla ${table} en Supabase ya contiene datos. Se detuvo la migración para evitar duplicados.`);
      }
    }

    await client.query('BEGIN');
    transactionStarted = true;

    for (const [table, columns] of Object.entries(tables)) {
      const rows = await readRows(db, table);
      for (const row of rows) {
        const placeholders = columns.map((_, index) => `$${index + 1}`).join(', ');
        const values = columns.map((column) => row[column]);
        await client.query(
          `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`,
          values
        );
      }
      console.log(`${table}: ${rows.length} registro(s) migrado(s).`);
    }

    for (const table of Object.keys(tables)) {
      await client.query(
        `SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE((SELECT MAX(id) FROM ${table}), 1), EXISTS(SELECT 1 FROM ${table}))`,
        [`public.${table}`]
      );
    }

    await client.query('COMMIT');
    transactionStarted = false;
    console.log('Migración finalizada. SQLite se conserva como respaldo local.');
  } catch (error) {
    if (transactionStarted) {
      await client.query('ROLLBACK');
    }
    throw error;
  } finally {
    if (client) client.release();
    await Promise.all([closeSqlite(db), pool.end()]);
  }
}

migrate().catch((error) => {
  console.error('Error durante la migración:', error.message);
  process.exitCode = 1;
});
