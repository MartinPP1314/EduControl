const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const sqlite3 = require('sqlite3').verbose();
const { calculateAttendanceMetrics, reconcileAttendanceAlerts } = require('../attendance-alerts');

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

async function seedAttendanceDatabase(db, records) {
  const schema = fs.readFileSync(path.join(__dirname, '..', 'database-schema.sqlite.sql'), 'utf8');
  await db.exec(schema);
  await db.run(
    `INSERT INTO users (rut, full_name, email, password_hash, role, active)
     VALUES ('11111111-1', 'Administrador', 'admin@test.cl', 'hash', 'admin', 1)`
  );
  await db.run(
    `INSERT INTO students (rut, first_name, last_name, status, inscription_date)
     VALUES ('22222222-2', 'Estudiante', 'Prueba', 'activo', '2026-01-01')`
  );
  await db.run(
    `INSERT INTO courses (name, level, academic_year, status)
     VALUES ('Curso de prueba', 'Nivel', '2026', 'activo')`
  );

  for (const record of records) {
    await db.run(
      `INSERT INTO attendance
        (student_id, course_id, attendance_date, status, recorded_by)
       VALUES (1, 1, ?, ?, 1)`,
      [record.attendance_date, record.status]
    );
  }
}

test('excludes justified absences from the rate and keeps the 85% boundary strict', () => {
  const justifiedRecords = [
    { attendance_date: '2026-03-01', status: 'Presente' },
    { attendance_date: '2026-03-02', status: 'Atrasado' },
    { attendance_date: '2026-03-03', status: 'Ausente' },
    { attendance_date: '2026-03-04', status: 'Justificado' }
  ];
  const metrics = calculateAttendanceMetrics(justifiedRecords);
  assert.equal(metrics.evaluableSessions, 3);
  assert.equal(metrics.attendancePercentage, (2 / 3) * 100);
  assert.equal(metrics.belowAttendanceThreshold, true);

  const exactThreshold = calculateAttendanceMetrics([
    ...Array.from({ length: 17 }, (_, index) => ({ attendance_date: `2026-04-${String(index + 1).padStart(2, '0')}`, status: 'Presente' })),
    ...Array.from({ length: 3 }, (_, index) => ({ attendance_date: `2026-05-${String(index + 1).padStart(2, '0')}`, status: 'Ausente' }))
  ]);
  assert.equal(exactThreshold.attendancePercentage, 85);
  assert.equal(exactThreshold.belowAttendanceThreshold, false);

  const justBelowThreshold = calculateAttendanceMetrics(Array.from({ length: 1000 }, (_, index) => ({
    attendance_date: new Date(Date.UTC(2024, 0, index + 1)).toISOString().slice(0, 10),
    status: index < 849 ? 'Presente' : 'Ausente'
  })));
  assert.ok(Math.abs(justBelowThreshold.attendancePercentage - 84.9) < 0.001);
  assert.equal(justBelowThreshold.belowAttendanceThreshold, true);
  assert.equal(calculateAttendanceMetrics([{ attendance_date: '2026-06-01', status: 'Justificado' }]).attendancePercentage, null);
});

test('detects one event per run of three absences and justified records break the streak', () => {
  const metrics = calculateAttendanceMetrics([
    { attendance_date: '2026-07-11', status: 'Ausente' },
    { attendance_date: '2026-07-06', status: 'Ausente' },
    { attendance_date: '2026-07-03', status: 'Ausente' },
    { attendance_date: '2026-07-02', status: 'Ausente' },
    { attendance_date: '2026-07-01', status: 'Ausente' },
    { attendance_date: '2026-07-04', status: 'Justificado' },
    { attendance_date: '2026-07-05', status: 'Ausente' },
    { attendance_date: '2026-07-07', status: 'Ausente' },
    { attendance_date: '2026-07-08', status: 'Atrasado' },
    { attendance_date: '2026-07-09', status: 'Ausente' },
    { attendance_date: '2026-07-10', status: 'Ausente' }
  ]);

  assert.deepEqual(metrics.streakEpisodes.map((episode) => episode.triggerDate), ['2026-07-03', '2026-07-07', '2026-07-11']);
  assert.equal(metrics.consecutiveAbsences, 3);
});

test('reconciliation is idempotent and creates a new low-attendance episode only after recovery', async (t) => {
  const db = createDatabase();
  t.after(() => db.close());
  await seedAttendanceDatabase(db, [
    { attendance_date: '2026-03-01', status: 'Ausente' },
    { attendance_date: '2026-03-02', status: 'Presente' },
    { attendance_date: '2026-03-03', status: 'Ausente' },
    { attendance_date: '2026-03-04', status: 'Ausente' },
    { attendance_date: '2026-03-05', status: 'Ausente' }
  ]);

  const input = { studentId: 1, courseId: 1, academicYear: '2026', db };
  await reconcileAttendanceAlerts(input);
  await reconcileAttendanceAlerts(input);
  let alerts = await db.all('SELECT alert_type, status FROM attendance_alerts ORDER BY alert_type');
  assert.equal(alerts.length, 2);
  assert.deepEqual(alerts.map((alert) => alert.alert_type), ['asistencia_bajo_85', 'tres_ausencias_consecutivas']);

  await db.run(
    `UPDATE attendance_alerts SET status = 'revisada'
     WHERE alert_type = 'asistencia_bajo_85'`
  );
  await reconcileAttendanceAlerts(input);
  const reviewedAlert = await db.get(
    `SELECT status FROM attendance_alerts WHERE alert_type = 'asistencia_bajo_85'`
  );
  assert.equal(reviewedAlert.status, 'revisada');

  await db.run(
    `UPDATE attendance SET status = 'Presente'
     WHERE student_id = 1 AND course_id = 1 AND attendance_date IN ('2026-03-01', '2026-03-03', '2026-03-04', '2026-03-05')`
  );
  await reconcileAttendanceAlerts(input);
  let lowAlerts = await db.all(
    `SELECT status, condition_cleared_at FROM attendance_alerts
     WHERE alert_type = 'asistencia_bajo_85' ORDER BY id`
  );
  assert.equal(lowAlerts.length, 1);
  assert.equal(lowAlerts[0].status, 'resuelta');
  assert.ok(lowAlerts[0].condition_cleared_at);
  const streakAlert = await db.get(
    `SELECT status, resolution_note FROM attendance_alerts
     WHERE alert_type = 'tres_ausencias_consecutivas'`
  );
  assert.equal(streakAlert.status, 'resuelta');
  assert.match(streakAlert.resolution_note, /secuencia ya no está presente/);

  await db.run(
    `INSERT INTO attendance (student_id, course_id, attendance_date, status, recorded_by)
     VALUES (1, 1, '2026-03-06', 'Ausente', 1)`
  );
  await reconcileAttendanceAlerts(input);
  await reconcileAttendanceAlerts(input);
  lowAlerts = await db.all(
    `SELECT status, condition_cleared_at FROM attendance_alerts
     WHERE alert_type = 'asistencia_bajo_85' ORDER BY id`
  );
  assert.equal(lowAlerts.length, 2);
  assert.ok(lowAlerts[0].condition_cleared_at);
  assert.equal(lowAlerts[1].status, 'pendiente');
  assert.equal(lowAlerts[1].condition_cleared_at, null);
});
