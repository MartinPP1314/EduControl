const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const test = require('node:test');
const sqlite3 = require('sqlite3').verbose();
const { createStudentQrCode, createStudentQrToken, hashStudentQrToken } = require('../student-qr');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function runSqlite(databasePath, sql, params = []) {
  return new Promise((resolve, reject) => {
    const database = new sqlite3.Database(databasePath);
    database.run(sql, params, function (error) {
      if (error) {
        return database.close(() => reject(error));
      }
      const result = { changes: this.changes };
      database.close((closeError) => closeError ? reject(closeError) : resolve(result));
    });
  });
}

function getSqlite(databasePath, sql, params = []) {
  return new Promise((resolve, reject) => {
    const database = new sqlite3.Database(databasePath);
    database.get(sql, params, (error, row) => {
      if (error) {
        return database.close(() => reject(error));
      }
      database.close((closeError) => closeError ? reject(closeError) : resolve(row));
    });
  });
}

async function waitForServer(child) {
  let output = '';
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`El servidor no inició: ${output}`)), 15000);
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      if (output.includes('EduControl escuchando en')) {
        clearTimeout(timeout);
        resolve();
      }
    });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`El servidor terminó con código ${code}: ${output}`));
    });
  });
}

test('HTTP sync transfers attendance and QR resolution enforces teacher access and duplicate protection', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'educontrol-sync-'));
  const databasePath = path.join(directory, 'isolated.db');
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      DATABASE_URL: '',
      SQLITE_PATH: databasePath,
      PORT: String(port),
      SESSION_SECRET: 'test-only-session-secret',
      NODE_ENV: 'test',
      EDUCONTROL_ENABLE_DEMO_USERS: 'true'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await waitForServer(child);

  const baseUrl = `http://127.0.0.1:${port}`;
  const loginResponse = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@educontrol.cl', password: 'admin123' })
  });
  assert.equal(loginResponse.status, 200);
  const session = await loginResponse.json();
  const headers = { Authorization: `Bearer ${session.access_token}` };

  const initialResponse = await fetch(`${baseUrl}/api/v1/sync/pull?cursor=0`, { headers });
  assert.equal(initialResponse.status, 200);
  const initial = await initialResponse.json();
  const student = initial.records.students[0];
  const course = initial.records.courses[0];
  assert.ok(student && course);

  const qrToken = createStudentQrToken();
  await runSqlite(databasePath, `
    INSERT INTO student_qr_credentials (student_id, token_hash, issued_by)
    VALUES (?, ?, ?)
  `, [student.id, hashStudentQrToken(qrToken), 1]);
  const qrResolveUrl = `${baseUrl}/api/v1/attendance/qr/resolve`;
  const resolvePayload = {
    code: createStudentQrCode(qrToken),
    course_id: course.id,
    attendance_date: '2026-03-02'
  };
  const adminQrResponse = await fetch(qrResolveUrl, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(resolvePayload)
  });
  assert.equal(adminQrResponse.status, 403);

  const teacherLoginResponse = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'profesor@educontrol.cl', password: 'profesor123' })
  });
  assert.equal(teacherLoginResponse.status, 200);
  const teacherSession = await teacherLoginResponse.json();
  const teacherHeaders = {
    Authorization: `Bearer ${teacherSession.access_token}`,
    'Content-Type': 'application/json'
  };
  const validQrResponse = await fetch(qrResolveUrl, {
    method: 'POST',
    headers: teacherHeaders,
    body: JSON.stringify(resolvePayload)
  });
  assert.equal(validQrResponse.status, 200);
  const resolvedQr = await validQrResponse.json();
  assert.equal(resolvedQr.student.id, student.id);
  assert.equal(resolvedQr.attendance, null);

  const academicYear = course.academic_year || String(new Date().getFullYear());
  await runSqlite(databasePath, `
    INSERT INTO students (rut, first_name, last_name, status, inscription_date)
    VALUES (?, ?, ?, ?, ?)
  `, ['44444444-4', 'Isidora', 'Vega', 'activo', `${academicYear}-03-01`]);
  const secondStudent = await getSqlite(databasePath,
    'SELECT id FROM students WHERE rut = ?', ['44444444-4']);
  await runSqlite(databasePath, `
    INSERT INTO courses (name, level, academic_year, teacher_id, status)
    VALUES (?, ?, ?, ?, ?)
  `, ['Curso QR de prueba', 'Segundo Año', academicYear, 2, 'activo']);
  const secondCourse = await getSqlite(databasePath,
    'SELECT id FROM courses WHERE name = ?', ['Curso QR de prueba']);
  await runSqlite(databasePath, `
    INSERT INTO enrollments (student_id, course_id, academic_year, status)
    VALUES (?, ?, ?, ?)
  `, [secondStudent.id, secondCourse.id, academicYear, 'activo']);
  const secondQrToken = createStudentQrToken();
  await runSqlite(databasePath, `
    INSERT INTO student_qr_credentials (student_id, token_hash, issued_by)
    VALUES (?, ?, ?)
  `, [secondStudent.id, hashStudentQrToken(secondQrToken), 1]);
  const secondQrResponse = await fetch(qrResolveUrl, {
    method: 'POST',
    headers: teacherHeaders,
    body: JSON.stringify({
      code: createStudentQrCode(secondQrToken),
      course_id: secondCourse.id,
      attendance_date: '2026-03-02'
    })
  });
  assert.equal(secondQrResponse.status, 200);
  const secondResolvedQr = await secondQrResponse.json();
  assert.equal(secondResolvedQr.student.id, secondStudent.id);
  assert.equal(secondResolvedQr.course.id, secondCourse.id);

  await runSqlite(databasePath, `
    INSERT INTO courses (name, level, academic_year, teacher_id, status)
    VALUES (?, ?, ?, ?, ?)
  `, ['Curso ajeno', 'Primer Año', '2026', 1, 'activo']);
  const unauthorizedCourse = await getSqlite(databasePath,
    'SELECT id FROM courses WHERE name = ?', ['Curso ajeno']);
  const otherCourseResponse = await fetch(qrResolveUrl, {
    method: 'POST',
    headers: teacherHeaders,
    body: JSON.stringify({ ...resolvePayload, course_id: unauthorizedCourse.id })
  });
  assert.equal(otherCourseResponse.status, 403);

  const teacherWebLoginResponse = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: 'profesor@educontrol.cl', password: 'profesor123' }),
    redirect: 'manual'
  });
  const teacherCookie = (teacherWebLoginResponse.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(teacherCookie);
  const unauthorizedHistory = await fetch(
    `${baseUrl}/historial?courseId=${unauthorizedCourse.id}`,
    { headers: { Cookie: teacherCookie } }
  );
  assert.equal(unauthorizedHistory.status, 403);
  const invalidCourseHistory = await fetch(
    `${baseUrl}/historial?courseId=not-a-number`,
    { headers: { Cookie: teacherCookie } }
  );
  assert.equal(invalidCourseHistory.status, 400);
  const authorizedHistory = await fetch(
    `${baseUrl}/historial?courseId=${course.id}`,
    { headers: { Cookie: teacherCookie } }
  );
  assert.equal(authorizedHistory.status, 200);

  await runSqlite(databasePath, `
    INSERT INTO attendance (student_id, course_id, attendance_date, status, recorded_by)
    VALUES (?, ?, ?, ?, ?)
  `, [student.id, course.id, '2026-03-02', 'Justificado', 2]);
  const duplicateQrResponse = await fetch(qrResolveUrl, {
    method: 'POST',
    headers: teacherHeaders,
    body: JSON.stringify(resolvePayload)
  });
  assert.equal(duplicateQrResponse.status, 200);
  const duplicateQr = await duplicateQrResponse.json();
  assert.equal(duplicateQr.attendance.status, 'Justificado');

  const invalidQrResponse = await fetch(qrResolveUrl, {
    method: 'POST',
    headers: teacherHeaders,
    body: JSON.stringify({ ...resolvePayload, code: 'EDUCONTROL:1:invalid' })
  });
  assert.equal(invalidQrResponse.status, 400);

  const webLoginResponse = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: 'admin@educontrol.cl', password: 'admin123' }),
    redirect: 'manual'
  });
  assert.equal(webLoginResponse.status, 302);
  const sessionCookie = (webLoginResponse.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(sessionCookie);
  const studentListResponse = await fetch(`${baseUrl}/admin/estudiantes`, {
    headers: { Cookie: sessionCookie }
  });
  assert.equal(studentListResponse.status, 200);
  const studentList = await studentListResponse.text();
  assert.match(studentList, /Renovar QR/);
  const activeQrId = studentList.match(/name="active_qr_id" value="(\d+)"/)?.[1];
  assert.ok(activeQrId);
  const issueQrOptions = {
    method: 'POST',
    headers: { Cookie: sessionCookie },
    body: new URLSearchParams({ active_qr_id: activeQrId }),
    redirect: 'manual'
  };
  const issueQrResponse = await fetch(`${baseUrl}/admin/estudiantes/${student.id}/qr`, issueQrOptions);
  assert.equal(issueQrResponse.status, 200);
  const issuedQrPage = await issueQrResponse.text();
  const qrPng = issuedQrPage.match(/<img class="qr-image" src="data:image\/png;base64,([^"]+)"/)?.[1];
  assert.ok(qrPng);
  assert.equal(Buffer.from(qrPng, 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.match(issuedQrPage, /download="educontrol-estudiante-/);
  const repeatedIssue = await fetch(`${baseUrl}/admin/estudiantes/${student.id}/qr`, issueQrOptions);
  assert.equal(repeatedIssue.status, 302);
  assert.equal(repeatedIssue.headers.get('location'), '/admin/estudiantes');
  const qrCounts = await getSqlite(databasePath, `
    SELECT SUM(CASE WHEN revoked_at IS NULL THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN revoked_at IS NOT NULL THEN 1 ELSE 0 END) AS revoked
    FROM student_qr_credentials WHERE student_id = ?
  `, [student.id]);
  assert.equal(qrCounts.active, 1);
  assert.equal(qrCounts.revoked, 1);
  const oldQrResponse = await fetch(qrResolveUrl, {
    method: 'POST',
    headers: teacherHeaders,
    body: JSON.stringify(resolvePayload)
  });
  assert.equal(oldQrResponse.status, 404);

  const pushResponse = await fetch(`${baseUrl}/api/v1/sync/push`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      operation: {
        operation_id: 'fa12739a-3b62-4f90-bd66-96b6aa5af984',
        entity_type: 'attendance',
        action: 'upsert',
        base_version: 0,
        payload: {
          student_id: student.id,
          course_id: course.id,
          attendance_date: '2026-03-01',
          status: 'Ausente',
          observation: 'Registro enviado desde el cliente móvil'
        }
      }
    })
  });
  assert.equal(pushResponse.status, 200);
  const pushed = await pushResponse.json();
  assert.equal(pushed.status, 'accepted');

  const webVisibleResponse = await fetch(
    `${baseUrl}/api/v1/sync/pull?cursor=${initial.cursor}`, { headers });
  const webVisible = await webVisibleResponse.json();
  const mobileChange = webVisible.changes.find((change) =>
    change.entity === 'attendance' && change.remote_id === pushed.remote_id);
  assert.equal(mobileChange.record.status, 'Ausente');

  await runSqlite(databasePath, 'UPDATE attendance SET status=? WHERE id=?',
    ['Presente', pushed.remote_id]);
  const reverseResponse = await fetch(
    `${baseUrl}/api/v1/sync/pull?cursor=${webVisible.cursor}`, { headers });
  const reverse = await reverseResponse.json();
  const webChange = reverse.changes.find((change) =>
    change.entity === 'attendance' && change.remote_id === pushed.remote_id);
  assert.equal(webChange.record.status, 'Presente');
});
