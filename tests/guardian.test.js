const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const sqlite3 = require('sqlite3').verbose();
const {
  getGuardianAlerts,
  getGuardianAttendanceRows,
  getGuardianStudent,
  getGuardianStudentCourses,
  getGuardianStudents,
  summarizeGuardianAttendance
} = require('../guardian-data');
const { migrateSqliteUserRoleConstraint } = require('../schema-migrations');

function createDatabase() {
  const db = new sqlite3.Database(':memory:');
  const exec = (sql) => new Promise((resolve, reject) => {
    db.exec(sql, (error) => error ? reject(error) : resolve());
  });
  const get = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (error, row) => error ? reject(error) : resolve(row));
  });
  const all = (sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows || []));
  });
  const run = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function (error) {
      if (error) return reject(error);
      resolve({ id: this.lastID, changes: this.changes });
    });
  });
  return {
    db,
    exec,
    get,
    all,
    run,
    close: () => new Promise((resolve, reject) => {
      db.close((error) => error ? reject(error) : resolve());
    })
  };
}

async function seedGuardianDatabase(database) {
  const schema = fs.readFileSync(path.join(__dirname, '..', 'database-schema.sqlite.sql'), 'utf8');
  await database.exec(schema);
  await database.exec(`
    INSERT INTO users (rut, full_name, email, password_hash, role) VALUES
      ('11111111-1', 'Administradora', 'admin@guardian.test', 'hash', 'admin'),
      ('22222222-2', 'Apoderada Uno', 'uno@guardian.test', 'hash', 'apoderado'),
      ('33333333-3', 'Apoderada Dos', 'dos@guardian.test', 'hash', 'apoderado'),
      ('44444444-4', 'Profesor', 'profesor@guardian.test', 'hash', 'profesor');
    INSERT INTO students (rut, first_name, last_name, status, inscription_date) VALUES
      ('55555555-5', 'Ana', 'Uno', 'activo', '2026-01-01'),
      ('66666666-6', 'Bruno', 'Dos', 'activo', '2026-01-01');
    INSERT INTO courses (name, level, academic_year, teacher_id) VALUES
      ('Curso A', '1°', '2026', 4),
      ('Curso B', '2°', '2026', 4);
    INSERT INTO enrollments (student_id, course_id, academic_year) VALUES
      (1, 1, '2026'),
      (2, 2, '2026');
    INSERT INTO guardian_students (guardian_user_id, student_id, relationship, active) VALUES
      (2, 1, 'Madre', 1),
      (2, 2, 'Tutora', 0),
      (3, 2, 'Madre', 1);
    INSERT INTO attendance (student_id, course_id, attendance_date, status, recorded_by) VALUES
      (1, 1, '2026-03-01', 'Presente', 4),
      (1, 1, '2026-03-02', 'Atrasado', 4),
      (1, 1, '2026-03-03', 'Ausente', 4),
      (1, 1, '2026-03-04', 'Justificado', 4),
      (2, 2, '2026-03-01', 'Ausente', 4);
    INSERT INTO attendance_alerts
      (student_id, course_id, academic_year, alert_type, trigger_date) VALUES
      (1, 1, '2026', 'asistencia_bajo_85', '2026-03-03'),
      (2, 2, '2026', 'asistencia_bajo_85', '2026-03-01');
  `);
}

test('guardian queries limit students, attendance, courses, and alerts to active links', async (t) => {
  const database = createDatabase();
  t.after(() => database.close());
  await seedGuardianDatabase(database);

  const students = await getGuardianStudents(database.all, 2);
  assert.deepEqual(students.map((student) => student.id), [1]);
  assert.equal(students[0].attendance_percentage, '66.7');
  assert.equal(students[0].absence_count, 1);

  assert.equal(await getGuardianStudent(database.get, 2, 2), undefined);
  assert.equal((await getGuardianStudentCourses(database.all, 2, 2)).length, 0);
  assert.equal((await getGuardianAttendanceRows(database.all, 2, 2)).length, 0);
  assert.deepEqual(
    (await getGuardianAlerts(database.all, 2)).map((alert) => alert.student_id),
    [1]
  );
  assert.equal(
    (await getGuardianAlerts(database.all, 2, { studentId: 2 })).length,
    0
  );
});

test('guardian attendance summary excludes justified records from the percentage', () => {
  const summary = summarizeGuardianAttendance([
    { status: 'Presente' },
    { status: 'Atrasado' },
    { status: 'Ausente' },
    { status: 'Justificado' }
  ]);
  assert.deepEqual(summary, {
    present: 1,
    late: 1,
    absent: 1,
    justified: 1,
    attendancePercentage: '66.7'
  });
  assert.equal(summarizeGuardianAttendance([{ status: 'Justificado' }]).attendancePercentage, null);
});

test('SQLite role migration preserves existing users and foreign-key references', async (t) => {
  const database = createDatabase();
  t.after(() => database.close());
  await database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rut TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'profesor', 'estudiante')),
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE students (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rut TEXT UNIQUE NOT NULL
    );
    CREATE TABLE courses (id INTEGER PRIMARY KEY, teacher_id INTEGER REFERENCES users(id));
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id));
    CREATE TABLE guardian_students (
      id INTEGER PRIMARY KEY,
      guardian_user_id INTEGER NOT NULL REFERENCES users(id),
      student_id INTEGER NOT NULL REFERENCES students(id),
      linked_by INTEGER REFERENCES users(id),
      UNIQUE (guardian_user_id, student_id)
    );
    INSERT INTO users (id, rut, full_name, email, password_hash, role) VALUES
      (1, '11111111-1', 'Admin', 'admin@test.cl', 'hash', 'admin'),
      (2, '22222222-2', 'Profesor', 'profesor@test.cl', 'hash', 'profesor');
    INSERT INTO students (id, rut) VALUES (1, '33333333-3');
    INSERT INTO courses (id, teacher_id) VALUES (1, 2);
    INSERT INTO audit_log (id, user_id) VALUES (1, 2);
  `);

  assert.equal(await migrateSqliteUserRoleConstraint(database), true);
  assert.equal(await migrateSqliteUserRoleConstraint(database), false);
  assert.deepEqual(
    (await database.all('SELECT id, role FROM users ORDER BY id')).map((user) => [user.id, user.role]),
    [[1, 'admin'], [2, 'profesor']]
  );
  await database.run(
    `INSERT INTO users (rut, full_name, email, password_hash, role)
     VALUES ('44444444-4', 'Apoderado', 'apoderado@test.cl', 'hash', 'apoderado')`
  );
  await database.run(
    'INSERT INTO guardian_students (guardian_user_id, student_id, linked_by) VALUES (3, 1, 1)'
  );
  assert.deepEqual(await database.all('PRAGMA foreign_key_check'), []);
});
