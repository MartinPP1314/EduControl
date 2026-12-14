const assert = require('node:assert/strict');
const test = require('node:test');
const { calculateAttendanceMetrics } = require('../attendance-alerts');
const { summarizeGuardianAttendance } = require('../guardian-data');
const { percentageLabel, summarizeAttendance } = require('../report-data');
const { createStudentQrCode, hashStudentQrToken, parseStudentQrCode, resolveStudentQr } = require('../student-qr');
const { isUuid, parseId } = require('../sync-api');

function attendance(...statuses) {
  return statuses.map((status, index) => ({
    status,
    attendance_date: `2026-03-${String(index + 1).padStart(2, '0')}`
  }));
}

test('Alertas: la asistencia vacía no activa el umbral', () => {
  const metrics = calculateAttendanceMetrics([]);
  assert.equal(metrics.evaluableSessions, 0);
  assert.equal(metrics.attendancePercentage, null);
  assert.equal(metrics.belowAttendanceThreshold, false);
});

test('Alertas: un atraso cuenta como asistencia', () => {
  const metrics = calculateAttendanceMetrics(attendance('Atrasado'));
  assert.equal(metrics.attendedCount, 1);
  assert.equal(metrics.attendancePercentage, 100);
});

test('Alertas: una fecha justificada no actualiza la última sesión evaluable', () => {
  const metrics = calculateAttendanceMetrics(attendance('Presente', 'Justificado'));
  assert.equal(metrics.latestEvaluableDate, '2026-03-01');
});

test('Alertas: dos faltas consecutivas todavía no generan un episodio', () => {
  const metrics = calculateAttendanceMetrics(attendance('Ausente', 'Ausente'));
  assert.equal(metrics.consecutiveAbsences, 2);
  assert.deepEqual(metrics.streakEpisodes, []);
});

test('Alertas: evalúa la racha por fecha sin modificar la entrada', () => {
  const records = Object.freeze(attendance('Ausente', 'Ausente', 'Ausente').reverse());
  assert.deepEqual(calculateAttendanceMetrics(records).streakEpisodes, [{
    startDate: '2026-03-01', triggerDate: '2026-03-03', consecutiveAbsences: 3
  }]);
});

test('Alertas: rechaza estados desconocidos', () => {
  assert.throws(() => calculateAttendanceMetrics(attendance('Pendiente')), /Pendiente/);
});

test('Informes: contabiliza los cuatro estados de asistencia', () => {
  assert.deepEqual(summarizeAttendance(attendance('Presente', 'Atrasado', 'Ausente', 'Justificado')), {
    Presente: 1, Atrasado: 1, Ausente: 1, Justificado: 1,
    evaluableSessions: 3, attendancePercentage: (2 / 3) * 100
  });
});

test('Informes: una sesión justificada no produce un porcentaje evaluable', () => {
  const summary = summarizeAttendance(attendance('Justificado'));
  assert.equal(summary.evaluableSessions, 0);
  assert.equal(summary.attendancePercentage, null);
});

test('Informes: omite estados ajenos al catálogo', () => {
  const summary = summarizeAttendance(attendance('Presente', 'Pendiente'));
  assert.equal(summary.evaluableSessions, 1);
  assert.equal(summary.attendancePercentage, 100);
});

test('Informes: muestra el porcentaje con un decimal', () => {
  assert.equal(percentageLabel(66.666), '66.7%');
});

test('Informes: distingue cero por ciento de ausencia de sesiones', () => {
  assert.equal(percentageLabel(0), '0.0%');
  assert.equal(percentageLabel(null), 'Sin sesiones evaluables');
});

test('Apoderados: una lista vacía conserva los conteos en cero', () => {
  assert.deepEqual(summarizeGuardianAttendance([]), {
    present: 0, late: 0, absent: 0, justified: 0, attendancePercentage: null
  });
});

test('Apoderados: redondea la asistencia que incluye atrasos', () => {
  const summary = summarizeGuardianAttendance(attendance('Atrasado', 'Presente', 'Ausente'));
  assert.equal(summary.late, 1);
  assert.equal(summary.attendancePercentage, '66.7');
});

const qrToken = 'A'.repeat(41) + '_-';

test('QR: recupera un token con caracteres Base64 URL', () => {
  const code = createStudentQrCode(qrToken);
  assert.equal(code, `EDUCONTROL:1:${qrToken}`);
  assert.equal(parseStudentQrCode(code), qrToken);
});

test('QR: rechaza otra versión y tokens con relleno', () => {
  assert.equal(parseStudentQrCode(`EDUCONTROL:2:${qrToken}`), null);
  assert.equal(parseStudentQrCode(createStudentQrCode(qrToken + '=')), null);
});

test('QR: el hash coincide con un vector conocido de SHA-256', () => {
  assert.equal(hashStudentQrToken('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('QR: rechaza una fecha inexistente antes de consultar datos', async () => {
  await assert.rejects(resolveStudentQr({
    user: { id: 2, role: 'profesor' },
    code: createStudentQrCode(qrToken),
    courseId: 1,
    attendanceDate: '2026-02-29'
  }), { statusCode: 400, code: 'invalid_session' });
});

test('Sincronización: convierte un identificador numérico de la API', () => {
  assert.equal(parseId('42', 'curso'), 42);
});

test('Sincronización: rechaza IDs fuera del rango de enteros seguros positivos', () => {
  for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseId(id, 'curso'), { statusCode: 400, code: 'invalid_id' });
  }
});

test('Sincronización: comprueba la versión y variante del UUID', () => {
  assert.equal(isUuid('FA12739A-3B62-4F90-BD66-96B6AA5AF984'), true);
  assert.equal(isUuid('fa12739a-3b62-0f90-bd66-96b6aa5af984'), false);
  assert.equal(isUuid('fa12739a-3b62-4f90-7d66-96b6aa5af984'), false);
});
