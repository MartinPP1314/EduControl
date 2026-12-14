const assert = require('node:assert/strict');
const test = require('node:test');
const {
  StudentQrError,
  createStudentQrCode,
  createStudentQrToken,
  hashStudentQrToken,
  parseStudentQrCode,
  resolveStudentQr
} = require('../student-qr');

function createDatabase({ course, student, enrollment, attendance } = {}) {
  return {
    async get(sql) {
      if (sql.includes('FROM courses')) return course === undefined
        ? { id: 8, name: '1° Básico', academic_year: '2026' }
        : course;
      if (sql.includes('FROM student_qr_credentials')) return student === undefined
        ? { id: 15, first_name: 'Camila', last_name: 'Rojas' }
        : student;
      if (sql.includes('FROM enrollments')) return enrollment === undefined ? { id: 21 } : enrollment;
      if (sql.includes('FROM attendance')) return attendance || null;
      throw new Error(`Consulta inesperada: ${sql}`);
    }
  };
}

test('student QR tokens are opaque, random, and parsed only in the supported format', () => {
  const firstToken = createStudentQrToken();
  const secondToken = createStudentQrToken();
  const code = createStudentQrCode(firstToken);

  assert.equal(firstToken.length, 43);
  assert.notEqual(firstToken, secondToken);
  assert.equal(parseStudentQrCode(code), firstToken);
  assert.equal(parseStudentQrCode('EDUCONTROL:1:student-15'), null);
  assert.equal(parseStudentQrCode('other-format'), null);
  assert.equal(hashStudentQrToken(firstToken).length, 64);
  assert.equal(code.includes('Camila'), false);
});

test('an assigned teacher resolves a QR only for an actively enrolled student', async () => {
  const token = createStudentQrToken();
  const result = await resolveStudentQr({
    db: createDatabase(),
    user: { id: 4, role: 'profesor' },
    code: createStudentQrCode(token),
    courseId: 8,
    attendanceDate: '2026-03-10'
  });

  assert.deepEqual(result, {
    student: { id: 15, full_name: 'Camila Rojas' },
    course: { id: 8, name: '1° Básico' },
    attendance: null
  });
});

test('QR resolution denies non-teachers and teachers assigned to another course', async () => {
  const code = createStudentQrCode(createStudentQrToken());

  await assert.rejects(resolveStudentQr({
    db: createDatabase(),
    user: { id: 1, role: 'admin' },
    code,
    courseId: 8,
    attendanceDate: '2026-03-10'
  }), (error) => error instanceof StudentQrError && error.statusCode === 403);

  await assert.rejects(resolveStudentQr({
    db: createDatabase({ course: null }),
    user: { id: 4, role: 'profesor' },
    code,
    courseId: 9,
    attendanceDate: '2026-03-10'
  }), (error) => error.code === 'course_forbidden');
});

test('revoked QR credentials and inactive enrollments cannot be used', async () => {
  const code = createStudentQrCode(createStudentQrToken());
  const options = {
    user: { id: 4, role: 'profesor' },
    code,
    courseId: 8,
    attendanceDate: '2026-03-10'
  };

  await assert.rejects(resolveStudentQr({
    ...options,
    db: createDatabase({ student: null })
  }), (error) => error.code === 'qr_not_found');

  await assert.rejects(resolveStudentQr({
    ...options,
    db: createDatabase({ enrollment: null })
  }), (error) => error.code === 'student_not_enrolled');
});

test('existing attendance is returned for duplicate prevention without changing its state', async () => {
  const result = await resolveStudentQr({
    db: createDatabase({ attendance: { id: 99, status: 'Justificado' } }),
    user: { id: 4, role: 'profesor' },
    code: createStudentQrCode(createStudentQrToken()),
    courseId: 8,
    attendanceDate: '2026-03-10'
  });

  assert.deepEqual(result.attendance, { status: 'Justificado' });
});
