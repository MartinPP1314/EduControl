async function getGuardianStudents(all, guardianUserId) {
  const rows = await all(`
    SELECT s.id, s.first_name, s.last_name, s.status AS student_status,
      gs.relationship,
      COUNT(CASE WHEN a.status <> 'Justificado' THEN a.id END) AS evaluable_count,
      SUM(CASE WHEN a.status IN ('Presente', 'Atrasado') THEN 1 ELSE 0 END) AS attended_count,
      SUM(CASE WHEN a.status = 'Ausente' THEN 1 ELSE 0 END) AS absence_count,
      SUM(CASE WHEN a.status = 'Atrasado' THEN 1 ELSE 0 END) AS late_count,
      MAX(a.attendance_date) AS last_attendance_date,
      (SELECT COUNT(DISTINCT e.course_id)
       FROM enrollments e
       WHERE e.student_id = s.id AND e.status = 'activo') AS active_course_count
    FROM guardian_students gs
    JOIN students s ON s.id = gs.student_id
    LEFT JOIN attendance a ON a.student_id = s.id
    WHERE gs.guardian_user_id = ? AND gs.active = 1
    GROUP BY s.id, s.first_name, s.last_name, s.status, gs.relationship
    ORDER BY s.last_name, s.first_name
  `, [guardianUserId]);

  return rows.map((row) => {
    const evaluableCount = Number(row.evaluable_count || 0);
    const attendedCount = Number(row.attended_count || 0);
    return {
      ...row,
      evaluable_count: evaluableCount,
      attended_count: attendedCount,
      absence_count: Number(row.absence_count || 0),
      late_count: Number(row.late_count || 0),
      active_course_count: Number(row.active_course_count || 0),
      attendance_percentage: evaluableCount ? ((attendedCount / evaluableCount) * 100).toFixed(1) : null
    };
  });
}

async function getGuardianStudent(get, guardianUserId, studentId) {
  return get(`
    SELECT s.id, s.first_name, s.last_name, s.status AS student_status, gs.relationship
    FROM students s
    JOIN guardian_students gs ON gs.student_id = s.id
    WHERE s.id = ? AND gs.guardian_user_id = ? AND gs.active = 1
  `, [studentId, guardianUserId]);
}

async function getGuardianStudentCourses(all, guardianUserId, studentId) {
  return all(`
    SELECT c.name, c.level, e.academic_year, e.status AS enrollment_status
    FROM enrollments e
    JOIN courses c ON c.id = e.course_id
    WHERE e.student_id = ?
      AND EXISTS (
        SELECT 1 FROM guardian_students gs
        WHERE gs.guardian_user_id = ? AND gs.student_id = e.student_id AND gs.active = 1
      )
    ORDER BY e.academic_year DESC, c.name
  `, [studentId, guardianUserId]);
}

async function getGuardianAttendanceRows(all, guardianUserId, studentId, filters = {}) {
  const conditions = [
    'a.student_id = ?',
    `EXISTS (
      SELECT 1 FROM guardian_students gs
      WHERE gs.guardian_user_id = ? AND gs.student_id = a.student_id AND gs.active = 1
    )`
  ];
  const params = [studentId, guardianUserId];
  if (filters.dateFrom) {
    conditions.push('a.attendance_date >= ?');
    params.push(filters.dateFrom);
  }
  if (filters.dateTo) {
    conditions.push('a.attendance_date <= ?');
    params.push(filters.dateTo);
  }

  return all(`
    SELECT a.id, a.attendance_date, a.status, c.name AS course_name,
      c.level AS course_level, c.academic_year
    FROM attendance a
    JOIN courses c ON c.id = a.course_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY a.attendance_date DESC, c.name
  `, params);
}

async function getGuardianAlerts(all, guardianUserId, filters = {}) {
  const conditions = ['gs.guardian_user_id = ?', 'gs.active = 1'];
  const params = [guardianUserId];
  if (filters.studentId) {
    conditions.push('aa.student_id = ?');
    params.push(filters.studentId);
  }
  if (filters.status) {
    conditions.push('aa.status = ?');
    params.push(filters.status);
  }
  return all(`
    SELECT aa.id, aa.student_id, aa.alert_type, aa.status, aa.attendance_percentage,
      aa.consecutive_absences, aa.streak_start_date, aa.trigger_date,
      aa.generated_at, aa.resolved_at, s.first_name, s.last_name,
      c.name AS course_name, c.level AS course_level, c.academic_year
    FROM attendance_alerts aa
    JOIN guardian_students gs ON gs.student_id = aa.student_id
    JOIN students s ON s.id = aa.student_id
    JOIN courses c ON c.id = aa.course_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY aa.generated_at DESC
  `, params);
}

function summarizeGuardianAttendance(records) {
  const summary = { present: 0, late: 0, absent: 0, justified: 0 };
  for (const record of records) {
    if (record.status === 'Presente') summary.present += 1;
    if (record.status === 'Atrasado') summary.late += 1;
    if (record.status === 'Ausente') summary.absent += 1;
    if (record.status === 'Justificado') summary.justified += 1;
  }
  const evaluableCount = summary.present + summary.late + summary.absent;
  summary.attendancePercentage = evaluableCount
    ? (((summary.present + summary.late) / evaluableCount) * 100).toFixed(1)
    : null;
  return summary;
}

module.exports = {
  getGuardianAlerts,
  getGuardianAttendanceRows,
  getGuardianStudent,
  getGuardianStudentCourses,
  getGuardianStudents,
  summarizeGuardianAttendance
};
