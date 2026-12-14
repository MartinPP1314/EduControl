const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const sqlite3 = require('sqlite3').verbose();
const ExcelJS = require('exceljs');
const { buildReport } = require('../report-data');
const { generateExcel, generatePdf } = require('../report-exporters');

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

async function seedReportDatabase(database) {
  const schema = fs.readFileSync(path.join(__dirname, '..', 'database-schema.sqlite.sql'), 'utf8');
  await database.exec(schema);
  await database.exec(`
    INSERT INTO users (rut, full_name, email, password_hash, role, active) VALUES
      ('11111111-1', 'Administradora', 'admin@reportes.test', 'hash', 'admin', 1),
      ('22222222-2', 'Profesora Uno', 'prof1@reportes.test', 'hash', 'profesor', 1),
      ('33333333-3', 'Profesor Dos', 'prof2@reportes.test', 'hash', 'profesor', 1);
    INSERT INTO students (rut, first_name, last_name, status, inscription_date) VALUES
      ('44444444-4', 'Ana', 'Alumna', 'activo', '2026-01-01'),
      ('55555555-5', 'Bruno', 'Estudiante', 'activo', '2026-01-01'),
      ('66666666-6', 'Carla', 'Estudiante', 'activo', '2026-01-01');
    INSERT INTO courses (name, level, academic_year, teacher_id, status) VALUES
      ('Curso A', '1°', '2026', 2, 'activo'),
      ('Curso B', '2°', '2026', 3, 'activo');
    INSERT INTO enrollments (student_id, course_id, academic_year, status) VALUES
      (1, 1, '2026', 'activo'),
      (2, 1, '2026', 'activo'),
      (1, 2, '2026', 'activo'),
      (3, 2, '2026', 'activo');
    INSERT INTO attendance (student_id, course_id, attendance_date, status, recorded_by) VALUES
      (1, 1, '2026-03-01', 'Presente', 2),
      (1, 1, '2026-03-02', 'Atrasado', 2),
      (1, 1, '2026-03-03', 'Ausente', 2),
      (1, 1, '2026-03-04', 'Justificado', 2),
      (2, 1, '2026-03-01', 'Ausente', 2),
      (1, 2, '2026-03-01', 'Presente', 3);
  `);
}

test('builds real-data reports with consistent attendance percentages', async (t) => {
  const database = createDatabase();
  t.after(() => database.close());
  await seedReportDatabase(database);

  const input = {
    all: database.all,
    get: database.get,
    filters: { courseId: null, studentId: null, dateFrom: '', dateTo: '' }
  };
  const teacher = { id: 2, role: 'profesor' };
  const studentReport = await buildReport({
    ...input,
    user: teacher,
    type: 'student',
    filters: { ...input.filters, studentId: 1 },
    establishmentName: 'Escuela de prueba'
  });
  assert.equal(studentReport.establishmentName, 'Escuela de prueba');
  assert.equal(studentReport.subject, 'Ana Alumna');
  assert.deepEqual(studentReport.sections[0].rows[0], {
    name: 'Ana Alumna',
    rut: '44444444-4',
    email: null,
    status: 'activo',
    inscriptionDate: '2026-01-01'
  });
  assert.equal(studentReport.sections[1].rows.length, 1);
  assert.equal(studentReport.sections[1].rows[0].course, 'Curso A');
  assert.equal(studentReport.sections[1].rows[0].attendancePercentage, '66.7%');
  assert.equal(studentReport.sections[2].rows.length, 4);
  assert.equal(studentReport.summary.find((item) => item.label === 'Clases registradas').value, 4);
  assert.equal(studentReport.summary.find((item) => item.label === 'Clases asistidas').value, 2);

  const courseReport = await buildReport({
    ...input,
    user: teacher,
    type: 'course',
    filters: { ...input.filters, courseId: 1, dateFrom: '2026-03-02', dateTo: '2026-03-03' }
  });
  assert.equal(courseReport.sections[0].rows.length, 2);
  assert.equal(courseReport.sections[0].rows[0].attendancePercentage, '50.0%');
  assert.equal(courseReport.sections[1].rows.length, 2);

  const periodReport = await buildReport({
    ...input,
    user: teacher,
    type: 'period',
    filters: { ...input.filters, dateFrom: '2026-03-02', dateTo: '2026-03-03' }
  });
  assert.equal(periodReport.sections[1].rows.length, 2);
  assert.equal(periodReport.summary.find((item) => item.label === 'Asistencia').value, '50.0%');

  const enrollmentReport = await buildReport({
    ...input,
    user: teacher,
    type: 'enrollments'
  });
  assert.equal(enrollmentReport.sections[0].rows.length, 2);
  assert.ok(enrollmentReport.sections[0].rows.every((row) => row.course === 'Curso A'));

  const incidentReport = await buildReport({
    ...input,
    user: teacher,
    type: 'incidents'
  });
  assert.equal(incidentReport.sections[0].rows.length, 3);
  assert.equal(incidentReport.summary.find((item) => item.label === 'Justificados').value, 1);
});

test('keeps report queries and generated files within authorized course scope', async (t) => {
  const database = createDatabase();
  t.after(() => database.close());
  await seedReportDatabase(database);

  const input = {
    all: database.all,
    get: database.get,
    filters: { courseId: 2, studentId: null, dateFrom: '', dateTo: '' }
  };
  await assert.rejects(
    buildReport({ ...input, user: { id: 2, role: 'profesor' }, type: 'course' }),
    (error) => error.statusCode === 404
  );
  for (const type of ['period', 'enrollments', 'incidents']) {
    await assert.rejects(
      buildReport({ ...input, user: { id: 2, role: 'profesor' }, type }),
      (error) => error.statusCode === 404
    );
  }
  await assert.rejects(
    buildReport({
      ...input,
      user: { id: 2, role: 'profesor' },
      type: 'student',
      filters: { ...input.filters, studentId: 3 }
    }),
    (error) => error.statusCode === 404
  );
  await assert.rejects(
    buildReport({
      ...input,
      user: { id: 9, role: 'estudiante' },
      type: 'course'
    }),
    (error) => error.statusCode === 403
  );

  const administratorReport = await buildReport({
    ...input,
    user: { id: 1, role: 'admin' },
    type: 'course'
  });
  const pdf = await generatePdf(administratorReport);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');

  const xlsx = await generateExcel(administratorReport);
  assert.equal(xlsx.subarray(0, 2).toString(), 'PK');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(xlsx);
  assert.equal(workbook.getWorksheet('Informe').getCell('A2').value, 'Informe general por curso');
  assert.ok(workbook.getWorksheet('Informe').getCell('A1').value);
});
