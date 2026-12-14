const attendanceStatuses = ['Presente', 'Ausente', 'Atrasado', 'Justificado'];

function calculateAttendanceMetrics(records) {
  const sortedRecords = [...records].sort((a, b) => String(a.attendance_date).localeCompare(String(b.attendance_date)));
  const evaluableRecords = sortedRecords.filter((record) => record.status !== 'Justificado');

  for (const record of sortedRecords) {
    if (!attendanceStatuses.includes(record.status)) {
      throw new Error(`Estado de asistencia no reconocido: ${record.status}`);
    }
  }

  const attendedCount = evaluableRecords.filter((record) => record.status === 'Presente' || record.status === 'Atrasado').length;
  const attendancePercentage = evaluableRecords.length
    ? (attendedCount / evaluableRecords.length) * 100
    : null;
  const streakEpisodes = [];
  let consecutiveAbsences = 0;
  let currentStreakStart = null;

  for (const record of sortedRecords) {
    if (record.status === 'Ausente') {
      consecutiveAbsences += 1;
      if (consecutiveAbsences === 1) currentStreakStart = record.attendance_date;
      if (consecutiveAbsences === 3) {
        streakEpisodes.push({
          triggerDate: record.attendance_date,
          startDate: currentStreakStart,
          consecutiveAbsences
        });
      }
    } else {
      consecutiveAbsences = 0;
      currentStreakStart = null;
    }
  }

  return {
    evaluableSessions: evaluableRecords.length,
    attendedCount,
    attendancePercentage,
    belowAttendanceThreshold: attendancePercentage !== null && attendancePercentage < 85,
    consecutiveAbsences,
    streakEpisodes,
    latestEvaluableDate: evaluableRecords.length
      ? evaluableRecords[evaluableRecords.length - 1].attendance_date
      : null
  };
}

async function reconcileAttendanceAlerts({ studentId, courseId, academicYear, db }) {
  const records = await db.all(
    'SELECT attendance_date, status FROM attendance WHERE student_id = ? AND course_id = ? ORDER BY attendance_date',
    [studentId, courseId]
  );
  const metrics = calculateAttendanceMetrics(records);
  const lowAttendanceAlert = await db.get(`
    SELECT id, status
    FROM attendance_alerts
    WHERE student_id = ? AND course_id = ? AND academic_year = ?
      AND alert_type = 'asistencia_bajo_85' AND condition_cleared_at IS NULL
    ORDER BY id DESC
    LIMIT 1
  `, [studentId, courseId, academicYear]);

  if (metrics.belowAttendanceThreshold) {
    if (!lowAttendanceAlert) {
      await db.run(`
        INSERT INTO attendance_alerts
          (student_id, course_id, academic_year, alert_type, status, attendance_percentage, trigger_date)
        VALUES (?, ?, ?, 'asistencia_bajo_85', 'pendiente', ?, ?)
        ON CONFLICT (student_id, course_id, academic_year, alert_type)
          WHERE alert_type = 'asistencia_bajo_85' AND condition_cleared_at IS NULL
        DO NOTHING
      `, [studentId, courseId, academicYear, metrics.attendancePercentage, metrics.latestEvaluableDate]);
    }

    const activeLowAttendanceAlert = await db.get(`
      SELECT id FROM attendance_alerts
      WHERE student_id = ? AND course_id = ? AND academic_year = ?
        AND alert_type = 'asistencia_bajo_85' AND condition_cleared_at IS NULL
      ORDER BY id DESC
      LIMIT 1
    `, [studentId, courseId, academicYear]);

    if (activeLowAttendanceAlert) {
      await db.run(
        'UPDATE attendance_alerts SET attendance_percentage = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        [metrics.attendancePercentage, activeLowAttendanceAlert.id]
      );
    }
  } else if (lowAttendanceAlert) {
    await db.run(`
      UPDATE attendance_alerts
      SET condition_cleared_at = CURRENT_TIMESTAMP,
        status = 'resuelta',
        resolved_at = COALESCE(resolved_at, CURRENT_TIMESTAMP),
        resolution_note = CASE WHEN status = 'resuelta' THEN resolution_note ELSE ? END,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND condition_cleared_at IS NULL
    `, ['El porcentaje de asistencia ya no está bajo el 85%.', lowAttendanceAlert.id]);
  }

  const activeStreakAlerts = await db.all(`
    SELECT id, trigger_date FROM attendance_alerts
    WHERE student_id = ? AND course_id = ? AND academic_year = ?
      AND alert_type = 'tres_ausencias_consecutivas'
      AND status IN ('pendiente', 'revisada')
  `, [studentId, courseId, academicYear]);
  const currentStreakDates = new Set(metrics.streakEpisodes.map((episode) => episode.triggerDate));
  for (const alert of activeStreakAlerts) {
    if (!currentStreakDates.has(alert.trigger_date)) {
      await db.run(`
        UPDATE attendance_alerts
        SET status = 'resuelta',
          resolved_at = CURRENT_TIMESTAMP,
          resolution_note = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status IN ('pendiente', 'revisada')
      `, ['La secuencia ya no está presente en los registros de asistencia.', alert.id]);
    }
  }

  for (const episode of metrics.streakEpisodes) {
    await db.run(`
      INSERT INTO attendance_alerts
        (student_id, course_id, academic_year, alert_type, status, consecutive_absences, streak_start_date, trigger_date)
      VALUES (?, ?, ?, 'tres_ausencias_consecutivas', 'pendiente', ?, ?, ?)
      ON CONFLICT (student_id, course_id, academic_year, alert_type, trigger_date)
        WHERE alert_type = 'tres_ausencias_consecutivas'
      DO NOTHING
    `, [studentId, courseId, academicYear, episode.consecutiveAbsences, episode.startDate, episode.triggerDate]);
  }

  return metrics;
}

module.exports = { calculateAttendanceMetrics, reconcileAttendanceAlerts };
