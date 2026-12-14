const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcryptjs');
const { applyOperation, buildSnapshot, SyncError } = require('../sync-api');

function createDatabase() {
  const raw = new sqlite3.Database(':memory:');
  const exec = (sql) => new Promise((resolve, reject) => {
    raw.exec(sql, (error) => error ? reject(error) : resolve());
  });
  const get = (sql, params = []) => new Promise((resolve, reject) => {
    raw.get(sql, params, (error, row) => error ? reject(error) : resolve(row));
  });
  const all = (sql, params = []) => new Promise((resolve, reject) => {
    raw.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows || []));
  });
  const run = (sql, params = []) => new Promise((resolve, reject) => {
    raw.run(sql, params, function (error) {
      if (error) return reject(error);
      resolve({ id: this.lastID, changes: this.changes });
    });
  });
  const withTransaction = async (callback) => {
    await run('BEGIN IMMEDIATE');
    try {
      const result = await callback();
      await run('COMMIT');
      return result;
    } catch (error) {
      await run('ROLLBACK');
      throw error;
    }
  };
  return {
    raw, exec, get, all, run, withTransaction,
    close: () => new Promise((resolve, reject) => {
      raw.close((error) => error ? reject(error) : resolve());
    })
  };
}

async function seed(db) {
  await db.exec(fs.readFileSync(path.join(__dirname, '..', 'database-schema.sqlite.sql'), 'utf8'));
  await db.run(
    `INSERT INTO users (rut, full_name, email, password_hash, role, active)
     VALUES ('11111111-1', 'Administrador', 'admin@test.cl', 'hash', 'admin', 1)`
  );
  await db.run(
    `INSERT INTO users (rut, full_name, email, password_hash, role, active)
     VALUES ('22222222-2', 'Profesor', 'teacher@test.cl', 'hash', 'profesor', 1)`
  );
  await db.run(
    `INSERT INTO students (rut, first_name, last_name, status, inscription_date)
     VALUES ('33333333-3', 'Estudiante', 'Prueba', 'activo', '2026-01-01')`
  );
  await db.run(
    `INSERT INTO courses (name, level, academic_year, teacher_id, status)
     VALUES ('Curso docente', 'Nivel', '2026', 2, 'activo')`
  );
  await db.run(
    `INSERT INTO courses (name, level, academic_year, teacher_id, status)
     VALUES ('Curso ajeno', 'Nivel', '2026', 1, 'activo')`
  );
  await db.run(
    `INSERT INTO enrollments (student_id, course_id, academic_year, status)
     VALUES (1, 1, '2026', 'activo')`
  );
  await db.run(
    `INSERT INTO enrollments (student_id, course_id, academic_year, status)
     VALUES (1, 2, '2026', 'activo')`
  );
}

function operation(overrides = {}) {
  return {
    operation_id: crypto.randomUUID(),
    entity_type: 'attendance',
    action: 'upsert',
    base_version: 0,
    payload: {
      student_id: 1,
      course_id: 1,
      attendance_date: '2026-03-01',
      status: 'Ausente',
      observation: ''
    },
    ...overrides
  };
}

function apply(db, user, request) {
  return applyOperation({
    db,
    withTransaction: db.withTransaction,
    logAudit: async (userId, entityType, entityId, action, details) => {
      await db.run(
        'INSERT INTO audit_log (user_id, entity_type, entity_id, action, details) VALUES (?, ?, ?, ?, ?)',
        [userId, entityType, entityId, action, JSON.stringify(details)]
      );
    },
    reconcileAttendanceAlerts: async () => {},
    bcrypt,
    user,
    operation: request
  });
}

test('attendance synchronization is idempotent and reports the correct attendance version', async (t) => {
  const db = createDatabase();
  t.after(() => db.close());
  await seed(db);
  const admin = { id: 1, role: 'admin' };
  const create = operation();

  const accepted = await apply(db, admin, create);
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.entity, 'attendance');
  assert.ok(accepted.version > 0);
  assert.deepEqual(await apply(db, admin, create), accepted);
  assert.equal(await db.get('SELECT COUNT(*) AS count FROM attendance').then((row) => row.count), 1);

  const correction = operation({
    remote_id: accepted.remote_id,
    base_version: accepted.version,
    payload: { ...create.payload, status: 'Presente' }
  });
  const updated = await apply(db, admin, correction);
  assert.ok(updated.version > accepted.version);
  assert.equal((await db.get('SELECT status FROM attendance WHERE id=?', [accepted.remote_id])).status,
    'Presente');

  await db.run('UPDATE attendance SET status=? WHERE id=?', ['Ausente', accepted.remote_id]);
  await assert.rejects(
    apply(db, admin, operation({
      remote_id: accepted.remote_id,
      base_version: updated.version,
      payload: { ...create.payload, status: 'Atrasado' }
    })),
    (error) => error instanceof SyncError && error.statusCode === 409
  );
});

test('teacher snapshots and attendance writes are limited to assigned courses', async (t) => {
  const db = createDatabase();
  t.after(() => db.close());
  await seed(db);
  const teacher = { id: 2, role: 'profesor', email: 'teacher@test.cl', rut: '22222222-2' };
  const snapshot = await buildSnapshot(db, teacher);
  assert.deepEqual(snapshot.records.courses.map((course) => course.name), ['Curso docente']);
  assert.deepEqual(snapshot.records.attendance, []);

  await assert.rejects(
    apply(db, teacher, operation({
      payload: { student_id: 1, course_id: 2, attendance_date: '2026-03-01', status: 'Ausente' }
    })),
    (error) => error instanceof SyncError && error.statusCode === 403
  );
});

test('guardian synchronization only includes actively linked students', async (t) => {
  const db = createDatabase();
  t.after(() => db.close());
  await seed(db);
  await db.run(
    `INSERT INTO users (rut, full_name, email, password_hash, role, active)
     VALUES ('44444444-4', 'Apoderado', 'guardian@test.cl', 'hash', 'apoderado', 1)`
  );
  await db.run(
    `INSERT INTO guardian_students (guardian_user_id, student_id, relationship, active)
     VALUES (3, 1, 'Madre', 1)`
  );
  await db.run(
    `INSERT INTO students (rut, first_name, last_name, status, inscription_date)
     VALUES ('55555555-5', 'Otro', 'Estudiante', 'activo', '2026-01-01')`
  );
  const snapshot = await buildSnapshot(db, {
    id: 3, role: 'apoderado', email: 'guardian@test.cl', rut: '44444444-4'
  });

  assert.deepEqual(snapshot.records.students.map((student) => student.id), [1]);
  assert.deepEqual(snapshot.records.guardian_students.map((link) => link.guardian_user_id), [3]);
});
