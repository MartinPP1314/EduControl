const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const ExcelJS = require('exceljs');

const admin = { email: 'admin@educontrol.cl', password: 'admin123' };
const teacher = { email: 'profesor@educontrol.cl', password: 'profesor123' };
let directory;
let child;
let closed;
let baseUrl;

before(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'educontrol-system-'));
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  baseUrl = `http://127.0.0.1:${port}`;

  child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      DATABASE_URL: '',
      SQLITE_PATH: path.join(directory, 'system.sqlite'),
      PORT: String(port),
      NODE_ENV: 'test',
      SESSION_SECRET: 'isolated-system-tests',
      EDUCONTROL_ENABLE_DEMO_USERS: 'true'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  closed = new Promise((resolve) => child.once('close', resolve));
  await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => finish(new Error(`El servidor no inició: ${output}`)), 15000);

    function finish(error) {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    }

    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes('EduControl escuchando en')) finish();
    });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.once('error', finish);
    child.once('exit', (code) => finish(new Error(`El servidor terminó con código ${code}: ${output}`)));
  });
});

after(async () => {
  if (child) {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
  if (directory) await rm(directory, { recursive: true, force: true });
});

function request(route, options = {}) {
  return fetch(baseUrl + route, { redirect: 'manual', signal: AbortSignal.timeout(10000), ...options });
}

function postJson(route, data, headers = {}) {
  return request(route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(data)
  });
}

function postForm(route, data, headers) {
  return request(route, { method: 'POST', body: new URLSearchParams(data), headers });
}

function bearer(token) {
  return { Authorization: `Bearer ${token}` };
}

function assertRedirect(response, location) {
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), location);
}

async function apiSession(credentials = admin) {
  const response = await postJson('/api/v1/auth/login', credentials);
  assert.equal(response.status, 200);
  return response.json();
}

async function webSession(credentials = admin) {
  const response = await postForm('/login', credentials);
  assertRedirect(response, '/dashboard');
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  return { Cookie: cookie };
}

async function snapshot(credentials = admin) {
  const session = await apiSession(credentials);
  const response = await request('/api/v1/sync/pull?cursor=0', {
    headers: bearer(session.access_token)
  });
  assert.equal(response.status, 200);
  return response.json();
}

function seededStudentAndCourse(records) {
  const enrollment = records.enrollments.find(({ student_id }) =>
    records.students.some((student) => student.id === student_id && student.rut === '33333333-3'));
  assert.ok(enrollment, 'Se esperaba la matrícula de la cuenta de demostración');
  return { studentId: enrollment.student_id, courseId: enrollment.course_id };
}

test('Web: la raíz dirige al inicio de sesión', async () => {
  assertRedirect(await request('/'), '/login');
});

test('Web: la página de inicio publica el formulario de acceso', async () => {
  const response = await request('/login');
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /name="email"/);
  assert.match(html, /type="password"/);
});

test('Web: el panel exige iniciar sesión', async () => {
  assertRedirect(await request('/dashboard'), '/login');
});

test('Web: una ruta inexistente responde con 404', async () => {
  assert.equal((await request('/ruta-de-prueba-inexistente')).status, 404);
});

test('API: el acceso rechaza credenciales incompletas', async () => {
  const response = await postJson('/api/v1/auth/login', { email: admin.email });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'invalid_credentials');
});

test('API: el acceso rechaza una contraseña incorrecta', async () => {
  const response = await postJson('/api/v1/auth/login', { ...admin, password: 'incorrecta' });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, 'invalid_credentials');
});

test('API: normaliza el correo y entrega una sesión de administrador', async () => {
  const response = await postJson('/api/v1/auth/login', { ...admin, email: ` ${admin.email.toUpperCase()} ` });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const session = await response.json();
  assert.equal(session.user.role, 'admin');
  assert.equal(session.user.email, admin.email);
  assert.ok(session.access_token && session.refresh_token);
});

test('API: el perfil corresponde al profesor autenticado', async () => {
  const session = await apiSession(teacher);
  const response = await request('/api/v1/auth/me', { headers: bearer(session.access_token) });
  assert.equal(response.status, 200);
  const { user } = await response.json();
  assert.equal(user.email, teacher.email);
  assert.equal(user.role, 'profesor');
});

test('API: renovar una sesión reemplaza los tokens anteriores', async () => {
  const session = await apiSession();
  const payload = { refresh_token: session.refresh_token };
  const renewal = await postJson('/api/v1/auth/refresh', payload);
  assert.equal(renewal.status, 200);
  const renewed = await renewal.json();
  assert.notEqual(renewed.access_token, session.access_token);
  assert.equal((await request('/api/v1/auth/me', { headers: bearer(renewed.access_token) })).status, 200);
  assert.equal((await request('/api/v1/auth/me', { headers: bearer(session.access_token) })).status, 401);
  assert.equal((await postJson('/api/v1/auth/refresh', payload)).status, 401);
});

test('API: cerrar sesión revoca el acceso y la renovación', async () => {
  const session = await apiSession();
  const headers = bearer(session.access_token);
  const logout = await request('/api/v1/auth/logout', { method: 'POST', headers });
  assert.equal(logout.status, 204);
  assert.equal((await request('/api/v1/auth/me', { headers })).status, 401);
  assert.equal((await postJson('/api/v1/auth/refresh', { refresh_token: session.refresh_token })).status, 401);
});

test('Sincronización: la descarga inicial incluye estudiantes, cursos y matrículas', async () => {
  const data = await snapshot();
  assert.equal(data.full, true);
  const { courseId } = seededStudentAndCourse(data.records);
  assert.ok(data.records.courses.some(({ id }) => id === courseId));
  assert.ok(Number.isSafeInteger(data.cursor));
});

test('Sincronización: rechaza un cursor negativo', async () => {
  const session = await apiSession();
  const response = await request('/api/v1/sync/pull?cursor=-1', {
    headers: bearer(session.access_token)
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'invalid_version');
});

test('Web: una contraseña incorrecta devuelve al formulario con un aviso', async () => {
  const response = await postForm('/login', { ...admin, password: 'incorrecta' });
  assertRedirect(response, '/login');
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const page = await request('/login', { headers: { Cookie: cookie } });
  assert.match(await page.text(), /Credenciales inv.lidas/);
});

test('Web: la cookie abre el panel y deja de servir tras cerrar sesión', async () => {
  const headers = await webSession();
  const dashboard = await request('/dashboard', { headers });
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /Administrador General/);
  assertRedirect(await request('/logout', { headers }), '/login');
  assertRedirect(await request('/dashboard', { headers }), '/login');
});

test('Administración: la lista muestra al estudiante matriculado de demostración', async () => {
  const response = await request('/admin/estudiantes', { headers: await webSession() });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /33333333-3/);
});

test('Administración: el botón de informe descarga el PDF del estudiante seleccionado', async () => {
  const headers = await webSession();
  const list = await request('/admin/estudiantes', { headers });
  const form = (await list.text()).match(/action="(\/reportes\/descargar\/pdf)"[^>]*>\s*<input[^>]+name="type" value="student"[^>]*>\s*<input[^>]+name="studentId" value="(\d+)"/);
  assert.ok(form);
  const route = `${form[1]}?type=student&studentId=${form[2]}`;
  assertRedirect(await request(route), '/login');
  const response = await request(route, { headers });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /attachment;.*educontrol-student-.*\.pdf/);
  assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
});

test('Administración: Generar QR muestra un PNG descargable para un estudiante sin QR', async () => {
  const headers = await webSession();
  const list = await request('/admin/estudiantes', { headers });
  const form = (await list.text()).match(/action="(\/admin\/estudiantes\/\d+\/qr)"[^>]*>\s*<input[^>]+name="active_qr_id" value=""/);
  assert.ok(form);
  const issued = await postForm(form[1], { active_qr_id: '' }, headers);
  assert.equal(issued.status, 200);
  assert.equal(issued.headers.get('cache-control'), 'no-store');
  const page = await issued.text();
  assert.match(page, /<img class="qr-image" src="data:image\/png;base64,iVBORw0KGgo/);
  assert.match(page, /download="educontrol-estudiante-\d+\.png"/);
});

test('Administración: un alta web con curso persiste al estudiante y su matrícula', async () => {
  const { records } = await snapshot();
  const { courseId } = seededStudentAndCourse(records);
  const form = {
    rut: '12345678-5', first_name: 'Elisa', last_name: 'Prueba',
    inscription_date: '2026-03-01', course_id: courseId
  };
  assertRedirect(await postForm('/admin/estudiantes', form, await webSession()), '/admin/estudiantes');
  const { records: updated } = await snapshot();
  const student = updated.students.find(({ rut }) => rut === form.rut);
  assert.equal(student?.first_name, 'Elisa');
  assert.ok(updated.enrollments.some(({ student_id, course_id, status }) =>
    student_id === student.id && course_id === courseId && status === 'activo'));
});

test('Administración: una sesión docente no abre la lista administrativa', async () => {
  const response = await request('/admin/estudiantes', { headers: await webSession(teacher) });
  assertRedirect(response, '/dashboard');
});

test('Asistencia: un registro web del profesor aparece en la sincronización móvil', async () => {
  const { records } = await snapshot(teacher);
  const { courseId, studentId } = seededStudentAndCourse(records);
  const date = '2026-03-03';
  const response = await postForm('/profesor/asistencia', {
    course_id: courseId,
    attendance_date: date,
    [`status_${studentId}`]: 'Atrasado',
    [`observation_${studentId}`]: 'Llegó después del inicio'
  }, await webSession(teacher));
  assertRedirect(response, `/profesor/asistencia?courseId=${courseId}&date=${date}`);
  const { records: updated } = await snapshot(teacher);
  const attendance = updated.attendance.find((row) =>
    row.student_id === studentId && row.course_id === courseId && row.attendance_date === date);
  assert.equal(attendance?.status, 'Atrasado');
  assert.equal(attendance?.observation, 'Llegó después del inicio');
});

async function downloadReport(format) {
  const { records } = await snapshot();
  const { courseId } = seededStudentAndCourse(records);
  const response = await request(`/reportes/descargar/${format}?type=course&courseId=${courseId}`, {
    headers: await webSession()
  });
  assert.equal(response.status, 200);
  return response;
}

test('Informes: la descarga PDF entrega un archivo con la firma esperada', async () => {
  const response = await downloadReport('pdf');
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.match(response.headers.get('content-disposition'), /^attachment;.*\.pdf"/);
  assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
});

test('Informes: la descarga Excel abre como un libro con datos del curso', async () => {
  const response = await downloadReport('excel');
  assert.match(response.headers.get('content-disposition'), /^attachment;.*\.xlsx"/);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await response.arrayBuffer());
  const rows = [];
  workbook.worksheets.forEach((sheet) => sheet.eachRow((row) => rows.push(row.values)));
  assert.match(JSON.stringify(rows), /33333333-3/);
});
