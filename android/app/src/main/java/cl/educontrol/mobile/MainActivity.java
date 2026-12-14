package cl.educontrol.mobile;

import android.app.Activity;
import android.annotation.SuppressLint;
import android.content.ContentValues;
import android.content.Intent;
import android.database.sqlite.SQLiteDatabase;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.Toast;
import android.util.Log;

import android.window.OnBackInvokedDispatcher;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

public final class MainActivity extends Activity {
    private static final int REQUEST_QR_SCAN = 7102;
    private static final int NAVY = Color.rgb(15, 23, 42);
    private static final int BLUE = Color.rgb(37, 99, 235);
    private static final int BG = Color.rgb(243, 246, 251);
    private static final int INK = Color.rgb(31, 41, 55);
    private static final int MUTED = Color.rgb(100, 116, 139);
    private static final String[] ATTENDANCE_STATUSES = {
            "Seleccionar", "Presente", "Ausente", "Atrasado", "Justificado"
    };

    private LocalDatabase database;
    private LocalDatabase.User user;
    private LinearLayout content;
    private boolean databaseReady;
    private String databaseInitError;
    private String screen = "dashboard";
    private String reportCourseId;
    private String historyCourseId = "";
    private String historyStatus = "";
    private String historyDateFrom = "";
    private String historyDateTo = "";
    private String attendanceCourseId;
    private String attendanceDate;
    private final Map<Long, Spinner> attendanceStatusFields = new HashMap<>();
    private final Map<Long, EditText> attendanceObservationFields = new HashMap<>();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        database = new LocalDatabase(this);
        render();
        initializeDatabase();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }
    }

    @Override
    protected void onDestroy() {
        database.close();
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    @Override
    protected void onActivityResult(int requestCode, int resultCode, android.content.Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_QR_SCAN && resultCode == RESULT_OK && "attendance".equals(screen)) {
            render();
        }
    }

    @SuppressLint("GestureBackNavigation")
    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        handleBack();
    }

    private void handleBack() {
        if (user != null && !"dashboard".equals(screen)) {
            screen = "dashboard";
            render();
            return;
        }
        super.onBackPressed();
    }

    private void render() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(BG);
        setContentView(root);
        if (user == null && !databaseReady) {
            renderDatabaseInitialization(root);
            return;
        }
        if (user == null) {
            renderLogin(root);
            return;
        }

        renderHeader(root);
        ScrollView scroll = new ScrollView(this);
        content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(18), dp(18), dp(18), dp(24));
        scroll.addView(content);
        root.addView(scroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        renderNavigation(root);

        switch (screen) {
            case "students":
                renderStudents();
                break;
            case "teachers":
                renderTeachers();
                break;
            case "courses":
                renderCourses();
                break;
            case "enrollments":
                renderEnrollments();
                break;
            case "attendance":
                renderAttendance();
                break;
            case "history":
                renderHistory();
                break;
            case "guardian":
                renderGuardianDashboard();
                break;
            case "reports":
                renderReports();
                break;
            default:
                renderDashboard();
        }
    }

    private void initializeDatabase() {
        new Thread(() -> {
            try {
                database.backupBeforeUpgrade();
                database.getWritableDatabase();
                runOnUiThread(() -> {
                    if (isDestroyed()) return;
                    databaseReady = true;
                    databaseInitError = null;
                    render();
                });
            } catch (RuntimeException error) {
                runOnUiThread(() -> {
                    if (isDestroyed()) return;
                    databaseInitError = error.getMessage();
                    render();
                });
            }
        }, "educontrol-database-init").start();
    }

    private void renderDatabaseInitialization(LinearLayout root) {
        LinearLayout wrapper = new LinearLayout(this);
        wrapper.setOrientation(LinearLayout.VERTICAL);
        wrapper.setGravity(Gravity.CENTER);
        wrapper.setPadding(dp(24), dp(24), dp(24), dp(24));
        TextView title = text("EduControl", 28, NAVY, true);
        title.setGravity(Gravity.CENTER);
        wrapper.addView(title);
        if (databaseInitError == null) {
            TextView loading = text("Preparando los datos locales…", 15, MUTED, false);
            loading.setGravity(Gravity.CENTER);
            wrapper.addView(loading, marginParams(0, 10, 0, 0));
        } else {
            TextView failure = text("No se pudo preparar la base local: " +
                    databaseInitError, 15, INK, false);
            wrapper.addView(failure, marginParams(0, 10, 0, 0));
            Button retry = button("Reintentar", true);
            wrapper.addView(retry, marginParams(0, 16, 0, 0));
            retry.setOnClickListener(v -> {
                databaseInitError = null;
                render();
                initializeDatabase();
            });
        }
        root.addView(wrapper, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void renderLogin(LinearLayout root) {
        ScrollView scroll = new ScrollView(this);
        LinearLayout wrapper = new LinearLayout(this);
        wrapper.setOrientation(LinearLayout.VERTICAL);
        wrapper.setGravity(Gravity.CENTER);
        wrapper.setPadding(dp(22), dp(28), dp(22), dp(28));
        scroll.addView(wrapper);

        LinearLayout card = card(wrapper);
        ImageView logo = new ImageView(this);
        logo.setImageResource(R.drawable.educontrol_logo);
        logo.setScaleType(ImageView.ScaleType.FIT_CENTER);
        card.addView(logo, marginParams(0, 0, 0, 12, dp(120), dp(90)));
        TextView title = text("EduControl", 30, NAVY, true);
        title.setGravity(Gravity.CENTER);
        card.addView(title);
        TextView subtitle = text("Control de asistencia estudiantil", 15, MUTED, false);
        subtitle.setGravity(Gravity.CENTER);
        card.addView(subtitle, marginParams(0, 4, 0, 18));

        EditText email = field(card, "Correo institucional", InputType.TYPE_CLASS_TEXT |
                InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        email.setSingleLine(true);
        email.setHint("usuario@educontrol.cl");
        EditText password = field(card, "Contraseña", InputType.TYPE_CLASS_TEXT |
                InputType.TYPE_TEXT_VARIATION_PASSWORD);
        password.setSingleLine(true);
        password.setHint("Contraseña");
        Button login = button("Ingresar", true);
        card.addView(login, marginParams(0, 14, 0, 0));
        login.setOnClickListener(v -> {
            String emailValue = email.getText().toString().trim();
            String passwordValue = password.getText().toString();
            if (emailValue.isEmpty() || passwordValue.isEmpty()) {
                toast("Ingresa tu correo y contraseña.");
                return;
            }
            login.setEnabled(false);
            login.setText(R.string.login_connecting);
            new Thread(() -> {
                LocalDatabase.User authenticated = null;
                String errorMessage = null;
                try {
                    JSONObject body = new JSONObject();
                    body.put("email", emailValue);
                    body.put("password", passwordValue);
                    JSONObject response = ApiClient.request(
                            "POST", "/api/v1/auth/login", body, null);
                    database.saveApiSession(response, passwordValue);
                    authenticated = database.authenticate(emailValue, passwordValue);
                    if (authenticated == null) {
                        errorMessage = "El servidor autenticó la cuenta, pero no se pudo guardar la sesión local.";
                    } else {
                        SyncScheduler.schedule(this);
                    }
                } catch (ApiClient.ApiException error) {
                    errorMessage = error.getMessage();
                } catch (IOException error) {
                    authenticated = database.authenticate(emailValue, passwordValue);
                    if (authenticated == null) errorMessage = "Sin conexión. No hay una sesión local para esta cuenta.";
                } catch (JSONException | RuntimeException error) {
                    errorMessage = "No se pudo iniciar sesión: " + error.getMessage();
                }
                LocalDatabase.User result = authenticated;
                String message = errorMessage;
                runOnUiThread(() -> {
                    if (isDestroyed()) return;
                    if (result == null) {
                        login.setEnabled(true);
                        login.setText(R.string.login_action);
                        toast(message == null ? "Credenciales inválidas." : message);
                        return;
                    }
                    user = result;
                    screen = "dashboard";
                    render();
                });
            }, "educontrol-login").start();
        });

        root.addView(scroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void renderHeader(LinearLayout root) {
        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(dp(16), dp(12), dp(12), dp(12));
        header.setBackgroundColor(NAVY);

        LinearLayout identity = new LinearLayout(this);
        identity.setOrientation(LinearLayout.VERTICAL);
        TextView brand = text("EduControl", 20, Color.WHITE, true);
        TextView account = text(user.fullName + " · " + roleName(user.role), 12,
                Color.rgb(203, 213, 225), false);
        identity.addView(brand);
        identity.addView(account);
        header.addView(identity, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1));

        Button sync = button("Sincronizar", false);
        sync.setTextColor(Color.WHITE);
        sync.setBackground(drawable(BLUE, 12));
        header.addView(sync, marginParams(0, 0, 8, 0));
        sync.setOnClickListener(v -> {
            String accountId = database.getSyncValue("account_remote_id");
            if (user.remoteId <= 0 || !String.valueOf(user.remoteId).equals(accountId) ||
                    database.getSyncValue("access_token") == null) {
                toast("Inicia sesión con conexión para habilitar la sincronización.");
                return;
            }
            SyncScheduler.schedule(this);
            toast("Sincronización programada. Se ejecutará al haber conexión.");
        });

        Button logout = button("Salir", false);
        logout.setTextColor(Color.WHITE);
        logout.setBackground(drawable(Color.rgb(51, 65, 85), 12));
        header.addView(logout);
        logout.setOnClickListener(v -> {
            String accessToken = database.getSyncValue("access_token");
            String accountId = database.getSyncValue("account_remote_id");
            if (accessToken != null && user.remoteId > 0 &&
                    String.valueOf(user.remoteId).equals(accountId)) {
                new Thread(() -> {
                    try {
                        ApiClient.request("POST", "/api/v1/auth/logout", null, accessToken);
                    } catch (IOException | ApiClient.ApiException error) {
                        Log.w("EduControlAuth", "No se pudo revocar la sesión remota al salir.", error);
                    }
                }, "educontrol-logout").start();
            }
            database.clearApiSession();
            SyncScheduler.cancel(this);
            user = null;
            screen = "dashboard";
            render();
        });
        root.addView(header);
    }

    private void renderNavigation(LinearLayout root) {
        HorizontalScrollView horizontal = new HorizontalScrollView(this);
        horizontal.setHorizontalScrollBarEnabled(false);
        horizontal.setBackgroundColor(Color.WHITE);
        LinearLayout nav = new LinearLayout(this);
        nav.setPadding(dp(10), dp(8), dp(10), dp(8));
        horizontal.addView(nav);
        addNavItem(nav, "Inicio", "dashboard");
        if ("admin".equals(user.role)) {
            addNavItem(nav, "Estudiantes", "students");
            addNavItem(nav, "Profesores", "teachers");
            addNavItem(nav, "Cursos", "courses");
            addNavItem(nav, "Matrículas", "enrollments");
            addNavItem(nav, "Historial", "history");
            addNavItem(nav, "Reportes", "reports");
        } else if ("profesor".equals(user.role)) {
            addNavItem(nav, "Asistencia", "attendance");
            addNavItem(nav, "Historial", "history");
            addNavItem(nav, "Reportes", "reports");
        } else if ("apoderado".equals(user.role)) {
            addNavItem(nav, "Mis estudiantes", "guardian");
        } else {
            addNavItem(nav, "Mi historial", "history");
        }
        root.addView(horizontal);
    }

    private void addNavItem(LinearLayout nav, String label, String destination) {
        Button item = button(label, destination.equals(screen));
        item.setTextSize(13);
        nav.addView(item, marginParams(0, 0, 7, 0));
        item.setOnClickListener(v -> {
            screen = destination;
            render();
        });
    }

    private void renderDashboard() {
        addSyncSummary();
        if ("admin".equals(user.role)) {
            addHeading("Panel administrativo", "Resumen general del establecimiento");
            LinearLayout stats = card(content);
            addStat(stats, "Estudiantes", count("SELECT COUNT(*) AS n FROM students"));
            addStat(stats, "Profesores", count("SELECT COUNT(*) AS n FROM users WHERE role='profesor'"));
            addStat(stats, "Cursos", count("SELECT COUNT(*) AS n FROM courses"));
            addStat(stats, "Registros de hoy", count(
                    "SELECT COUNT(*) AS n FROM attendance WHERE attendance_date=?", today()));
            addAuditList();
            return;
        }

        if ("profesor".equals(user.role)) {
            List<Map<String, String>> courses = database.query(
                    "SELECT c.*, (SELECT COUNT(*) FROM enrollments e WHERE e.course_id=c.id AND e.status='activo') AS students " +
                            "FROM courses c WHERE c.teacher_id=? ORDER BY c.name",
                    String.valueOf(user.id));
            addHeading("Panel del profesor", "Tus cursos y asistencia");
            LinearLayout stats = card(content);
            addStat(stats, "Cursos asignados", String.valueOf(courses.size()));
            addStat(stats, "Estudiantes activos", count(
                    "SELECT COUNT(*) AS n FROM enrollments e JOIN courses c ON c.id=e.course_id " +
                            "WHERE c.teacher_id=? AND e.status='activo'", String.valueOf(user.id)));
            for (Map<String, String> course : courses) {
                LinearLayout item = card(content);
                item.addView(text(value(course, "name"), 18, NAVY, true));
                item.addView(text(value(course, "level") + " · " +
                        value(course, "academic_year") + " · " + value(course, "status"),
                        14, MUTED, false), marginParams(0, 5, 0, 0));
                Button attendance = button("Registrar asistencia", true);
                item.addView(attendance, marginParams(0, 12, 0, 0));
                attendance.setOnClickListener(v -> {
                    attendanceCourseId = value(course, "id");
                    attendanceDate = today();
                    screen = "attendance";
                    render();
                });
            }
            return;
        }

        if ("apoderado".equals(user.role)) renderGuardianDashboard();
        else addStudentDashboard();
    }

    private void addSyncSummary() {
        LinearLayout status = card(content);
        status.addView(text("Sincronización", 16, NAVY, true));
        if (user.remoteId <= 0) {
            status.addView(text("Esta cuenta está trabajando en modo local. Inicia sesión con conexión " +
                    "para vincularla al servidor.", 13, MUTED, false),
                    marginParams(0, 5, 0, 0));
            return;
        }
        List<Map<String, String>> counts = database.query(
                "SELECT SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending, " +
                        "SUM(CASE WHEN status='conflict' THEN 1 ELSE 0 END) AS conflicts, " +
                        "SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed " +
                        "FROM sync_outbox WHERE actor_remote_id=?", String.valueOf(user.remoteId));
        Map<String, String> row = counts.isEmpty() ? new HashMap<>() : counts.get(0);
        status.addView(text("Pendientes: " + valueOrZero(row, "pending") +
                " · Conflictos: " + valueOrZero(row, "conflicts") +
                " · Errores: " + valueOrZero(row, "failed"),
                13, MUTED, false), marginParams(0, 5, 0, 0));
        List<Map<String, String>> issues = database.query(
                "SELECT last_error FROM sync_outbox WHERE actor_remote_id=? " +
                        "AND status IN ('conflict','failed') ORDER BY updated_at DESC LIMIT 3",
                String.valueOf(user.remoteId));
        for (Map<String, String> issue : issues) {
            status.addView(text(value(issue, "last_error"), 13,
                    Color.rgb(185, 28, 28), false), marginParams(0, 5, 0, 0));
        }
        String syncError = database.getSyncValue("last_sync_error");
        if (syncError != null) {
            status.addView(text("Conexión: " + syncError, 13,
                    Color.rgb(185, 28, 28), false), marginParams(0, 5, 0, 0));
        }
    }

    private void renderGuardianDashboard() {
        addHeading("Mis estudiantes", "Información de los estudiantes vinculados a tu cuenta");
        List<Map<String, String>> students = database.query(
                "SELECT s.id, s.first_name, s.last_name, s.rut FROM guardian_students gs " +
                        "JOIN students s ON s.id=gs.student_id " +
                        "WHERE gs.guardian_user_remote_id=? AND gs.active=1 " +
                        "ORDER BY s.last_name, s.first_name", String.valueOf(user.remoteId));
        if (students.isEmpty()) {
            addEmpty(card(content), "No hay estudiantes vinculados o aún no se ha sincronizado la información.");
            return;
        }
        for (Map<String, String> student : students) {
            String studentId = value(student, "id");
            LinearLayout panel = card(content);
            panel.addView(text(value(student, "first_name") + " " + value(student, "last_name"),
                    18, NAVY, true));
            panel.addView(text("RUT: " + value(student, "rut"), 13, MUTED, false));
            List<Map<String, String>> summary = database.query(
                    "SELECT COUNT(*) AS total, " +
                            "SUM(CASE WHEN status='Ausente' THEN 1 ELSE 0 END) AS absent, " +
                            "SUM(CASE WHEN status='Atrasado' THEN 1 ELSE 0 END) AS late, " +
                            "SUM(CASE WHEN status='Justificado' THEN 1 ELSE 0 END) AS justified " +
                            "FROM attendance WHERE student_id=?", studentId);
            Map<String, String> totals = summary.isEmpty() ? new HashMap<>() : summary.get(0);
            panel.addView(text("Registros: " + valueOrZero(totals, "total") +
                    " · Inasistencias: " + valueOrZero(totals, "absent") +
                    " · Atrasos: " + valueOrZero(totals, "late") +
                    " · Justificados: " + valueOrZero(totals, "justified"),
                    14, INK, false), marginParams(0, 8, 0, 0));
            List<Map<String, String>> attendance = database.query(
                    "SELECT attendance_date, status FROM attendance WHERE student_id=? " +
                            "ORDER BY attendance_date DESC LIMIT 5", studentId);
            for (Map<String, String> record : attendance) {
                panel.addView(text(value(record, "attendance_date") + " · " +
                        value(record, "status"), 13, MUTED, false), marginParams(0, 5, 0, 0));
            }
        }
    }

    private void addStudentDashboard() {
        List<Map<String, String>> students = database.query(
                "SELECT * FROM students WHERE email=? OR rut=? LIMIT 1", user.email, user.rut);
        String studentId = students.isEmpty() ? "0" : value(students.get(0), "id");
        List<Map<String, String>> summary = database.query(
                "SELECT COUNT(*) AS total, " +
                        "SUM(CASE WHEN status='Presente' THEN 1 ELSE 0 END) AS present, " +
                        "SUM(CASE WHEN status='Atrasado' THEN 1 ELSE 0 END) AS late, " +
                        "SUM(CASE WHEN status='Ausente' THEN 1 ELSE 0 END) AS absent " +
                        "FROM attendance WHERE student_id=?", studentId);
        Map<String, String> totals = summary.isEmpty() ? new HashMap<>() : summary.get(0);
        int total = integer(value(totals, "total"));
        int attended = integer(value(totals, "present")) + integer(value(totals, "late"));
        String percentage = total == 0 ? "0.0" :
                String.format(Locale.US, "%.1f", 100.0 * attended / total);

        addHeading("Hola, " + (students.isEmpty() ? user.fullName :
                value(students.get(0), "first_name") + " " + value(students.get(0), "last_name")),
                "Tu resumen de asistencia");
        LinearLayout stats = card(content);
        addStat(stats, "Asistencia", percentage + "%");
        addStat(stats, "Clases registradas", String.valueOf(total));
        addStat(stats, "Ausencias", valueOrZero(totals, "absent"));
        addStat(stats, "Atrasos", valueOrZero(totals, "late"));

        LinearLayout coursesCard = card(content);
        coursesCard.addView(text("Mis cursos", 18, NAVY, true));
        List<Map<String, String>> courses = database.query(
                "SELECT c.name, c.level, c.academic_year, c.status FROM enrollments e " +
                        "JOIN courses c ON c.id=e.course_id WHERE e.student_id=? " +
                        "ORDER BY e.academic_year DESC, c.name", studentId);
        if (courses.isEmpty()) addEmpty(coursesCard, "Aún no tienes cursos inscritos.");
        for (Map<String, String> course : courses) {
            addDivider(coursesCard);
            coursesCard.addView(text(value(course, "name"), 16, INK, true));
            coursesCard.addView(text(value(course, "level") + " · " +
                    value(course, "academic_year") + " · " + value(course, "status"),
                    14, MUTED, false));
        }
        List<Map<String, String>> latest = database.query(
                "SELECT attendance_date, status FROM attendance WHERE student_id=? " +
                        "ORDER BY attendance_date DESC LIMIT 1", studentId);
        if (!latest.isEmpty()) {
            LinearLayout last = card(content);
            last.addView(text("Última asistencia", 18, NAVY, true));
            last.addView(text(value(latest.get(0), "attendance_date") + " · " +
                    value(latest.get(0), "status"), 15, INK, false), marginParams(0, 7, 0, 0));
        }
    }

    private void addAuditList() {
        LinearLayout card = card(content);
        card.addView(text("Actividad reciente", 18, NAVY, true));
        List<Map<String, String>> rows = database.query(
                "SELECT a.entity_type, a.action, a.created_at, COALESCE(u.full_name,'Sistema') AS name " +
                        "FROM audit_log a LEFT JOIN users u ON u.id=a.user_id " +
                        "ORDER BY a.created_at DESC LIMIT 8");
        if (rows.isEmpty()) {
            addEmpty(card, "Todavía no hay actividad registrada.");
            return;
        }
        for (Map<String, String> row : rows) {
            addDivider(card);
            card.addView(text(value(row, "name") + " · " + value(row, "entity_type"),
                    15, INK, true));
            card.addView(text(value(row, "action") + " · " + value(row, "created_at"),
                    13, MUTED, false));
        }
    }

    private void renderStudents() {
        addHeading("Estudiantes", "Registro y estado de matrícula");
        LinearLayout form = card(content);
        form.addView(text("Nuevo estudiante", 18, NAVY, true));
        EditText rut = field(form, "RUT", InputType.TYPE_CLASS_TEXT);
        EditText first = field(form, "Nombres", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS);
        EditText last = field(form, "Apellidos", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS);
        EditText email = field(form, "Correo (opcional)", InputType.TYPE_CLASS_TEXT |
                InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        EditText date = field(form, "Fecha de inscripción (AAAA-MM-DD)", InputType.TYPE_CLASS_TEXT);
        date.setText(today());
        SelectField status = addSelect(form, "Estado", new String[]{"Activo", "Inactivo"},
                new String[]{"activo", "inactivo"}, null);
        SelectField course = addRecordSelect(form, "Curso inicial (opcional)",
                database.query("SELECT id, name, academic_year FROM courses WHERE status='activo' ORDER BY name"),
                "name", "academic_year", null, true);
        Button save = button("Guardar estudiante", true);
        form.addView(save, marginParams(0, 14, 0, 0));
        save.setOnClickListener(v -> {
            String rutValue = rut.getText().toString().trim();
            String firstValue = first.getText().toString().trim();
            String lastValue = last.getText().toString().trim();
            String dateValue = date.getText().toString().trim();
            if (rutValue.isEmpty() || firstValue.isEmpty() || lastValue.isEmpty()) {
                toast("Completa RUT, nombres y apellidos.");
                return;
            }
            if (!validRut(rutValue)) {
                toast("El RUT ingresado no es válido.");
                return;
            }
            if (!validDate(dateValue)) {
                toast("Usa una fecha válida con formato AAAA-MM-DD.");
                return;
            }
            SQLiteDatabase sql = database.getWritableDatabase();
            sql.beginTransaction();
            try {
                ContentValues values = new ContentValues();
                values.put("rut", rutValue);
                values.put("first_name", firstValue);
                values.put("last_name", lastValue);
                putOptional(values, "email", email.getText().toString().trim());
                values.put("status", status.selectedValue());
                values.put("inscription_date", dateValue);
                long id = database.insert("students", values);
                JSONObject studentPayload = payload(
                        "rut", rutValue, "first_name", firstValue, "last_name", lastValue,
                        "email", email.getText().toString().trim(), "status", status.selectedValue(),
                        "inscription_date", dateValue);
                database.queueUpsert("student", id, user.remoteId, studentPayload);
                String courseId = course.selectedValue();
                if (!courseId.isEmpty()) {
                    long enrollmentId = insertEnrollmentIfMissing(id, Long.parseLong(courseId),
                            courseYear(courseId), "activo");
                    database.queueUpsert("enrollment", enrollmentId, user.remoteId, payload(
                            "student_id", id, "course_id", courseId,
                            "academic_year", courseYear(courseId), "status", "activo"));
                }
                database.addAudit(user.id, "student", id, "create", rutValue);
                sql.setTransactionSuccessful();
                toast("Estudiante registrado.");
                scheduleSyncIfAuthenticated();
                render();
            } catch (RuntimeException error) {
                toast(databaseError(error));
            } finally {
                sql.endTransaction();
            }
        });

        LinearLayout list = card(content);
        list.addView(text("Listado", 18, NAVY, true));
        List<Map<String, String>> students = database.query(
                "SELECT rut, first_name, last_name, email, status, inscription_date " +
                        "FROM students ORDER BY last_name, first_name");
        if (students.isEmpty()) addEmpty(list, "No hay estudiantes registrados.");
        for (Map<String, String> student : students) {
            addDivider(list);
            list.addView(text(value(student, "first_name") + " " + value(student, "last_name"),
                    16, INK, true));
            list.addView(text("RUT: " + value(student, "rut") + " · " +
                    value(student, "status"), 14, MUTED, false));
            list.addView(text(valueOrDash(student, "email") + " · Inscripción: " +
                    value(student, "inscription_date"), 13, MUTED, false));
        }
    }

    private void renderTeachers() {
        addHeading("Profesores", "Cuentas docentes del sistema");
        LinearLayout form = card(content);
        form.addView(text("Nuevo profesor", 18, NAVY, true));
        EditText rut = field(form, "RUT", InputType.TYPE_CLASS_TEXT);
        EditText name = field(form, "Nombre completo", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS);
        EditText email = field(form, "Correo", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        EditText password = field(form, "Contraseña", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        Button save = button("Guardar profesor", true);
        form.addView(save, marginParams(0, 14, 0, 0));
        save.setOnClickListener(v -> {
            String rutValue = rut.getText().toString().trim();
            String nameValue = name.getText().toString().trim();
            String emailValue = email.getText().toString().trim();
            String passwordValue = password.getText().toString();
            if (rutValue.isEmpty() || nameValue.isEmpty() || emailValue.isEmpty() || passwordValue.isEmpty()) {
                toast("Completa todos los campos.");
                return;
            }
            if (!validRut(rutValue)) {
                toast("El RUT ingresado no es válido.");
                return;
            }
            try {
                ContentValues values = new ContentValues();
                values.put("rut", rutValue);
                values.put("full_name", nameValue);
                values.put("email", emailValue);
                values.put("password_hash", LocalDatabase.hashPassword(passwordValue));
                values.put("role", "profesor");
                values.put("active", 1);
                long id = database.insert("users", values);
                database.queueUpsert("professor", id, user.remoteId, payload(
                        "rut", rutValue, "full_name", nameValue, "email", emailValue,
                        "password", passwordValue));
                database.addAudit(user.id, "user", id, "create", emailValue);
                toast("Profesor registrado.");
                scheduleSyncIfAuthenticated();
                render();
            } catch (RuntimeException error) {
                toast(databaseError(error));
            }
        });

        LinearLayout list = card(content);
        list.addView(text("Profesores registrados", 18, NAVY, true));
        List<Map<String, String>> teachers = database.query(
                "SELECT rut, full_name, email FROM users WHERE role='profesor' ORDER BY full_name");
        if (teachers.isEmpty()) addEmpty(list, "No hay profesores registrados.");
        for (Map<String, String> teacher : teachers) {
            addDivider(list);
            list.addView(text(value(teacher, "full_name"), 16, INK, true));
            list.addView(text(value(teacher, "rut") + " · " + value(teacher, "email"),
                    14, MUTED, false));
        }
    }

    private void renderCourses() {
        addHeading("Cursos", "Cursos, profesores responsables y año académico");
        LinearLayout form = card(content);
        form.addView(text("Crear curso", 18, NAVY, true));
        EditText name = field(form, "Nombre", InputType.TYPE_CLASS_TEXT);
        EditText level = field(form, "Nivel o grado", InputType.TYPE_CLASS_TEXT);
        EditText year = field(form, "Año académico", InputType.TYPE_CLASS_NUMBER);
        year.setText(currentYear());
        SelectField teacher = addRecordSelect(form, "Profesor responsable (opcional)",
                database.query("SELECT id, full_name FROM users WHERE role='profesor' AND active=1 ORDER BY full_name"),
                "full_name", null, null, true);
        SelectField status = addSelect(form, "Estado", new String[]{"Activo", "Inactivo"},
                new String[]{"activo", "inactivo"}, null);
        Button save = button("Guardar curso", true);
        form.addView(save, marginParams(0, 14, 0, 0));
        save.setOnClickListener(v -> {
            String nameValue = name.getText().toString().trim();
            String levelValue = level.getText().toString().trim();
            String yearValue = year.getText().toString().trim();
            if (nameValue.isEmpty() || levelValue.isEmpty() || yearValue.isEmpty()) {
                toast("Completa nombre, nivel y año.");
                return;
            }
            try {
                ContentValues values = new ContentValues();
                values.put("name", nameValue);
                values.put("level", levelValue);
                values.put("academic_year", yearValue);
                putOptional(values, "teacher_id", teacher.selectedValue());
                values.put("status", status.selectedValue());
                long id = database.insert("courses", values);
                database.queueUpsert("course", id, user.remoteId, payload(
                        "name", nameValue, "level", levelValue, "academic_year", yearValue,
                        "teacher_id", teacher.selectedValue(), "status", status.selectedValue()));
                database.addAudit(user.id, "course", id, "create", nameValue);
                toast("Curso creado.");
                scheduleSyncIfAuthenticated();
                render();
            } catch (RuntimeException error) {
                toast(databaseError(error));
            }
        });

        LinearLayout list = card(content);
        list.addView(text("Cursos disponibles", 18, NAVY, true));
        List<Map<String, String>> courses = database.query(
                "SELECT c.id, c.name, c.level, c.academic_year, c.status, " +
                        "COALESCE(u.full_name,'Sin asignar') AS teacher, " +
                        "(SELECT COUNT(*) FROM enrollments e WHERE e.course_id=c.id AND e.status='activo') AS students " +
                        "FROM courses c LEFT JOIN users u ON u.id=c.teacher_id " +
                        "ORDER BY c.academic_year DESC, c.name");
        if (courses.isEmpty()) addEmpty(list, "No hay cursos registrados.");
        for (Map<String, String> course : courses) {
            addDivider(list);
            list.addView(text(value(course, "name") + " · " + value(course, "level"),
                    16, INK, true));
            list.addView(text(value(course, "academic_year") + " · " +
                    value(course, "teacher") + " · " + value(course, "students") +
                    " estudiantes · " + value(course, "status"), 13, MUTED, false));
        }
    }

    private void renderEnrollments() {
        addHeading("Matrículas", "Inscripción de estudiantes en cursos");
        LinearLayout form = card(content);
        form.addView(text("Inscribir estudiante", 18, NAVY, true));
        SelectField student = addRecordSelect(form, "Estudiante",
                database.query("SELECT id, first_name, last_name, rut FROM students WHERE status='activo' ORDER BY last_name, first_name"),
                "first_name", "last_name", "rut", false);
        SelectField course = addRecordSelect(form, "Curso",
                database.query("SELECT id, name, academic_year FROM courses WHERE status='activo' ORDER BY name"),
                "name", "academic_year", null, false);
        EditText year = field(form, "Año académico", InputType.TYPE_CLASS_NUMBER);
        year.setText(currentYear());
        Button save = button("Guardar matrícula", true);
        form.addView(save, marginParams(0, 14, 0, 0));
        save.setOnClickListener(v -> {
            String studentId = student.selectedValue();
            String courseId = course.selectedValue();
            String yearValue = year.getText().toString().trim();
            if (studentId.isEmpty() || courseId.isEmpty() || yearValue.isEmpty()) {
                toast("Selecciona estudiante, curso y año.");
                return;
            }
            try {
                ContentValues values = new ContentValues();
                values.put("student_id", Long.parseLong(studentId));
                values.put("course_id", Long.parseLong(courseId));
                values.put("academic_year", yearValue);
                values.put("status", "activo");
                long id = database.insert("enrollments", values);
                database.queueUpsert("enrollment", id, user.remoteId, payload(
                        "student_id", studentId, "course_id", courseId,
                        "academic_year", yearValue, "status", "activo"));
                database.addAudit(user.id, "enrollment", id, "create", studentId + ":" + courseId);
                toast("Matrícula creada.");
                scheduleSyncIfAuthenticated();
                render();
            } catch (RuntimeException error) {
                toast(databaseError(error));
            }
        });

        LinearLayout list = card(content);
        list.addView(text("Listado de matrículas", 18, NAVY, true));
        List<Map<String, String>> rows = database.query(
                "SELECT s.first_name, s.last_name, s.rut, c.name AS course, " +
                        "e.academic_year, e.status FROM enrollments e " +
                        "JOIN students s ON s.id=e.student_id JOIN courses c ON c.id=e.course_id " +
                        "ORDER BY e.academic_year DESC, c.name, s.last_name");
        if (rows.isEmpty()) addEmpty(list, "No hay matrículas registradas.");
        for (Map<String, String> row : rows) {
            addDivider(list);
            list.addView(text(value(row, "first_name") + " " + value(row, "last_name"),
                    16, INK, true));
            list.addView(text(value(row, "rut") + " · " + value(row, "course") +
                    " · " + value(row, "academic_year") + " · " + value(row, "status"),
                    13, MUTED, false));
        }
    }

    private void renderAttendance() {
        addHeading("Registrar asistencia", "Marca el estado de cada estudiante del curso");
        List<Map<String, String>> courses = database.query(
                "SELECT id, name, academic_year FROM courses WHERE teacher_id=? ORDER BY name",
                String.valueOf(user.id));
        LinearLayout filters = card(content);
        if (courses.isEmpty()) {
            filters.addView(text("No tienes cursos activos asignados.", 15, MUTED, false));
            return;
        }
        SelectField course = addRecordSelect(filters, "Curso", courses, "name", "academic_year",
                attendanceCourseId, false);
        EditText date = field(filters, "Fecha (AAAA-MM-DD)", InputType.TYPE_CLASS_TEXT);
        date.setText(attendanceDate == null ? today() : attendanceDate);
        Button load = button("Cargar lista", true);
        filters.addView(load, marginParams(0, 12, 0, 0));
        load.setOnClickListener(v -> {
            if (!validDate(date.getText().toString().trim())) {
                toast("Usa una fecha válida con formato AAAA-MM-DD.");
                return;
            }
            attendanceCourseId = course.selectedValue();
            attendanceDate = date.getText().toString().trim();
            render();
        });

        if ("profesor".equals(user.role)) {
            Button scanQr = button("Registrar con código QR", false);
            filters.addView(scanQr, marginParams(0, 10, 0, 0));
            scanQr.setOnClickListener(v -> {
                String selectedCourseId = course.selectedValue();
                String selectedDate = date.getText().toString().trim();
                if (selectedCourseId.isEmpty() || !validDate(selectedDate)) {
                    toast("Selecciona un curso y una fecha válida antes de escanear.");
                    return;
                }
                String accountRemoteId = database.getSyncValue("account_remote_id");
                if (user.remoteId <= 0 || !String.valueOf(user.remoteId).equals(accountRemoteId) ||
                        database.getSyncValue("access_token") == null) {
                    toast("Inicia sesión con la cuenta del profesor para validar el QR.");
                    return;
                }
                List<Map<String, String>> remoteCourse = database.query(
                        "SELECT remote_id FROM courses WHERE id=?", selectedCourseId);
                if (remoteCourse.isEmpty() || value(remoteCourse.get(0), "remote_id").isEmpty()) {
                    toast("Sincroniza los cursos antes de registrar con QR.");
                    scheduleSyncIfAuthenticated();
                    return;
                }
                attendanceCourseId = selectedCourseId;
                attendanceDate = selectedDate;
                Intent intent = new Intent(this, QrScannerActivity.class);
                intent.putExtra(QrScannerActivity.EXTRA_LOCAL_COURSE_ID,
                        Long.parseLong(selectedCourseId));
                intent.putExtra(QrScannerActivity.EXTRA_REMOTE_COURSE_ID,
                        Long.parseLong(value(remoteCourse.get(0), "remote_id")));
                intent.putExtra(QrScannerActivity.EXTRA_ATTENDANCE_DATE, selectedDate);
                intent.putExtra(QrScannerActivity.EXTRA_LOCAL_USER_ID, user.id);
                intent.putExtra(QrScannerActivity.EXTRA_REMOTE_USER_ID, user.remoteId);
                startActivityForResult(intent, REQUEST_QR_SCAN);
            });
        }

        String courseId = course.selectedValue();
        if (courseId.isEmpty()) return;
        String currentDate = date.getText().toString().trim();
        List<Map<String, String>> students = database.query(
                "SELECT s.id, s.first_name, s.last_name, s.rut, a.status, a.observation " +
                        "FROM enrollments e JOIN students s ON s.id=e.student_id " +
                        "LEFT JOIN attendance a ON a.student_id=s.id AND a.course_id=e.course_id AND a.attendance_date=? " +
                        "WHERE e.course_id=? AND e.status='activo' AND s.status='activo' " +
                        "ORDER BY s.last_name, s.first_name", currentDate, courseId);
        LinearLayout roster = card(content);
        roster.addView(text("Lista del curso", 18, NAVY, true));
        attendanceStatusFields.clear();
        attendanceObservationFields.clear();
        if (students.isEmpty()) {
            addEmpty(roster, "No hay estudiantes inscritos en este curso.");
            return;
        }
        for (Map<String, String> student : students) {
            long studentId = Long.parseLong(value(student, "id"));
            addDivider(roster);
            roster.addView(text(value(student, "first_name") + " " +
                    value(student, "last_name"), 16, INK, true));
            roster.addView(text(value(student, "rut"), 13, MUTED, false));
            SelectField status = addSelect(roster, "Estado",
                    ATTENDANCE_STATUSES, ATTENDANCE_STATUSES,
                    value(student, "status"));
            EditText observation = field(roster, "Observación (opcional)", InputType.TYPE_CLASS_TEXT |
                    InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
            observation.setText(value(student, "observation"));
            attendanceStatusFields.put(studentId, status.spinner);
            attendanceObservationFields.put(studentId, observation);
        }
        Button save = button("Guardar asistencia", true);
        roster.addView(save, marginParams(0, 16, 0, 0));
        save.setOnClickListener(v -> saveAttendance(courseId, currentDate));
    }

    private void saveAttendance(String courseId, String date) {
        for (Spinner status : attendanceStatusFields.values()) {
            if ("Seleccionar".equals(status.getSelectedItem().toString())) {
                toast("Selecciona un estado para cada estudiante.");
                return;
            }
        }
        SQLiteDatabase sql = database.getWritableDatabase();
        sql.beginTransaction();
        try {
            for (Map.Entry<Long, Spinner> entry : attendanceStatusFields.entrySet()) {
                long studentId = entry.getKey();
                String status = entry.getValue().getSelectedItem().toString();
                String observation = attendanceObservationFields.get(studentId).getText().toString().trim();
                List<Map<String, String>> existing = database.query(
                        "SELECT id FROM attendance WHERE student_id=? AND course_id=? AND attendance_date=?",
                        String.valueOf(studentId), courseId, date);
                ContentValues values = new ContentValues();
                values.put("status", status);
                values.put("observation", observation);
                values.put("recorded_by", user.id);
                values.put("updated_at", nowTimestamp());
                if (existing.isEmpty()) {
                    values.put("student_id", studentId);
                    values.put("course_id", Long.parseLong(courseId));
                    values.put("attendance_date", date);
                    values.put("created_at", nowTimestamp());
                    values.put("updated_at", nowTimestamp());
                    long id = database.insert("attendance", values);
                    database.queueUpsert("attendance", id, user.remoteId, payload(
                            "student_id", studentId, "course_id", courseId,
                            "attendance_date", date, "status", status, "observation", observation));
                    database.addAudit(user.id, "attendance", id, "create",
                            studentId + ":" + courseId + ":" + status);
                } else {
                    long id = Long.parseLong(value(existing.get(0), "id"));
                    database.update("attendance", values, "id=?",
                            String.valueOf(id));
                    database.queueUpsert("attendance", id, user.remoteId, payload(
                            "student_id", studentId, "course_id", courseId,
                            "attendance_date", date, "status", status, "observation", observation));
                    database.addAudit(user.id, "attendance",
                            id, "update",
                            studentId + ":" + courseId + ":" + status);
                }
            }
            sql.setTransactionSuccessful();
            toast("Asistencia guardada correctamente.");
            scheduleSyncIfAuthenticated();
            screen = "history";
            render();
        } catch (RuntimeException error) {
            toast(databaseError(error));
        } finally {
            sql.endTransaction();
        }
    }

    private void renderHistory() {
        addHeading("Historial de asistencia", "Consulta los registros guardados en este teléfono");
        LinearLayout filters = card(content);
        SelectField course = null;
        if (!"estudiante".equals(user.role)) {
            String sql = "SELECT id, name, academic_year FROM courses " +
                    ("profesor".equals(user.role) ? "WHERE teacher_id=? " : "") +
                    "ORDER BY name";
            List<Map<String, String>> courses = "profesor".equals(user.role)
                    ? database.query(sql, String.valueOf(user.id))
                    : database.query(sql);
            course = addRecordSelect(filters, "Curso (opcional)", courses,
                    "name", "academic_year", historyCourseId, true);
        }
        SelectField status = addSelect(filters, "Estado",
                new String[]{"Todos", "Presente", "Ausente", "Atrasado", "Justificado"},
                new String[]{"", "Presente", "Ausente", "Atrasado", "Justificado"},
                historyStatus);
        EditText from = field(filters, "Desde (AAAA-MM-DD)", InputType.TYPE_CLASS_TEXT);
        EditText to = field(filters, "Hasta (AAAA-MM-DD)", InputType.TYPE_CLASS_TEXT);
        from.setText(historyDateFrom);
        to.setText(historyDateTo);
        Button filter = button("Filtrar", true);
        filters.addView(filter, marginParams(0, 12, 0, 0));

        SelectField courseFilter = course;
        filter.setOnClickListener(v -> {
            String fromValue = from.getText().toString().trim();
            String toValue = to.getText().toString().trim();
            if ((!fromValue.isEmpty() && !validDate(fromValue)) ||
                    (!toValue.isEmpty() && !validDate(toValue)) ||
                    (!fromValue.isEmpty() && !toValue.isEmpty() && fromValue.compareTo(toValue) > 0)) {
                toast("Revisa el rango de fechas.");
                return;
            }
            historyCourseId = courseFilter == null ? "" : courseFilter.selectedValue();
            historyStatus = status.selectedValue();
            historyDateFrom = fromValue;
            historyDateTo = toValue;
            render();
        });
        renderHistoryResults();
    }

    private void renderHistoryResults() {
        StringBuilder sql = new StringBuilder(
                "SELECT a.attendance_date, a.status, a.observation, s.first_name, s.last_name, s.rut, " +
                        "c.name AS course_name, u.full_name AS teacher_name " +
                        "FROM attendance a JOIN students s ON s.id=a.student_id " +
                        "JOIN courses c ON c.id=a.course_id JOIN users u ON u.id=a.recorded_by WHERE 1=1");
        List<String> args = new ArrayList<>();
        if ("estudiante".equals(user.role)) {
            sql.append(" AND a.student_id=(SELECT id FROM students WHERE email=? OR rut=? LIMIT 1)");
            args.add(user.email);
            args.add(user.rut);
        } else if ("profesor".equals(user.role)) {
            sql.append(" AND c.teacher_id=?");
            args.add(String.valueOf(user.id));
        }
        if (!historyCourseId.isEmpty()) {
            sql.append(" AND a.course_id=?");
            args.add(historyCourseId);
        }
        if (!historyStatus.isEmpty()) {
            sql.append(" AND a.status=?");
            args.add(historyStatus);
        }
        if (!historyDateFrom.isEmpty()) {
            sql.append(" AND a.attendance_date>=?");
            args.add(historyDateFrom);
        }
        if (!historyDateTo.isEmpty()) {
            sql.append(" AND a.attendance_date<=?");
            args.add(historyDateTo);
        }
        sql.append(" ORDER BY a.attendance_date DESC, s.last_name, s.first_name");
        LinearLayout results = card(content);
        results.addView(text("Registros", 18, NAVY, true));
        List<Map<String, String>> rows = database.query(sql.toString(), args.toArray(new String[0]));
        if (rows.isEmpty()) addEmpty(results, "No hay registros con estos filtros.");
        for (Map<String, String> row : rows) {
            addDivider(results);
            results.addView(text(value(row, "first_name") + " " + value(row, "last_name"),
                    16, INK, true));
            results.addView(text(value(row, "attendance_date") + " · " +
                    value(row, "course_name") + " · " + value(row, "status"),
                    14, BLUE, true));
            results.addView(text(valueOrDash(row, "observation") + " · " +
                    value(row, "teacher_name"), 13, MUTED, false));
        }
    }

    private void renderReports() {
        addHeading("Reportes por curso", "Resumen de asistencia por estudiante");
        String coursesSql = "SELECT id, name, academic_year FROM courses " +
                ("profesor".equals(user.role) ? "WHERE teacher_id=? " : "") + "ORDER BY name";
        List<Map<String, String>> courses = "profesor".equals(user.role)
                ? database.query(coursesSql, String.valueOf(user.id))
                : database.query(coursesSql);
        LinearLayout filters = card(content);
        SelectField selected = addRecordSelect(filters, "Curso", courses,
                "name", "academic_year", reportCourseId, false);
        Button show = button("Ver reporte", true);
        filters.addView(show, marginParams(0, 12, 0, 0));
        show.setOnClickListener(v -> {
            reportCourseId = selected.selectedValue();
            render();
        });
        if (!courses.isEmpty()) {
            reportCourseId = selected.selectedValue();
            addReport(reportCourseId);
        }
        else addEmpty(card(content), "No hay cursos para mostrar.");
    }

    private void addReport(String courseId) {
        if (courseId == null || courseId.isEmpty()) return;
        List<Map<String, String>> courseRows = database.query(
                "SELECT name, level, academic_year FROM courses WHERE id=?", courseId);
        if (courseRows.isEmpty()) return;
        Map<String, String> course = courseRows.get(0);
        LinearLayout report = card(content);
        report.addView(text(value(course, "name") + " · " + value(course, "level"),
                18, NAVY, true));
        report.addView(text("Año académico " + value(course, "academic_year"),
                13, MUTED, false));
        List<Map<String, String>> rows = database.query(
                "SELECT s.first_name, s.last_name, s.rut, " +
                        "SUM(CASE WHEN a.status='Presente' THEN 1 ELSE 0 END) AS present, " +
                        "SUM(CASE WHEN a.status='Atrasado' THEN 1 ELSE 0 END) AS late, " +
                        "SUM(CASE WHEN a.status='Ausente' THEN 1 ELSE 0 END) AS absent, " +
                        "SUM(CASE WHEN a.status='Justificado' THEN 1 ELSE 0 END) AS justified, " +
                        "COUNT(a.id) AS total FROM enrollments e JOIN students s ON s.id=e.student_id " +
                        "LEFT JOIN attendance a ON a.student_id=s.id AND a.course_id=e.course_id " +
                        "WHERE e.course_id=? AND e.status='activo' " +
                        "GROUP BY s.id ORDER BY s.last_name, s.first_name", courseId);
        if (rows.isEmpty()) addEmpty(report, "Este curso no tiene estudiantes inscritos.");
        for (Map<String, String> row : rows) {
            int total = integer(value(row, "total"));
            int present = integer(value(row, "present"));
            int late = integer(value(row, "late"));
            String percentage = total == 0 ? "0.0" :
                    String.format(Locale.US, "%.1f", 100.0 * (present + late) / total);
            addDivider(report);
            report.addView(text(value(row, "first_name") + " " + value(row, "last_name"),
                    16, INK, true));
            report.addView(text("RUT " + value(row, "rut") + " · Presentes " + present +
                    " · Atrasos " + late + " · Ausencias " + valueOrZero(row, "absent") +
                    " · Justificados " + valueOrZero(row, "justified") +
                    " · Asistencia " + percentage + "%", 13, MUTED, false));
        }
    }

    private void addHeading(String title, String subtitle) {
        content.addView(text(title, 25, NAVY, true), marginParams(0, 0, 0, 4));
        content.addView(text(subtitle, 14, MUTED, false), marginParams(0, 0, 0, 14));
    }

    private LinearLayout card(LinearLayout parent) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(16), dp(16), dp(16), dp(16));
        card.setBackground(drawable(Color.WHITE, 16));
        card.setElevation(dp(2));
        parent.addView(card, marginParams(0, 0, 0, 14));
        return card;
    }

    private EditText field(LinearLayout parent, String label, int inputType) {
        TextView caption = text(label, 13, INK, true);
        parent.addView(caption, marginParams(0, 12, 0, 4));
        EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setTextSize(15);
        input.setInputType(inputType);
        input.setPadding(dp(12), dp(9), dp(12), dp(9));
        input.setBackground(drawable(Color.rgb(248, 250, 252), 10));
        parent.addView(input, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(48)));
        return input;
    }

    private SelectField addRecordSelect(LinearLayout parent, String label,
                                        List<Map<String, String>> rows, String firstColumn,
                                        String secondColumn, String thirdColumn,
                                        boolean optional) {
        List<String> labels = new ArrayList<>();
        List<String> ids = new ArrayList<>();
        if (optional) {
            labels.add("Sin seleccionar");
            ids.add("");
        }
        for (Map<String, String> row : rows) {
            StringBuilder item = new StringBuilder(value(row, firstColumn));
            if (secondColumn != null) item.append(" ").append(value(row, secondColumn));
            if (thirdColumn != null) item.append(" · ").append(value(row, thirdColumn));
            labels.add(item.toString());
            ids.add(value(row, "id"));
        }
        return addSelect(parent, label, labels.toArray(new String[0]),
                ids.toArray(new String[0]), null);
    }

    private SelectField addSelect(LinearLayout parent, String label, String[] labels,
                                  String[] values, String selectedValue) {
        parent.addView(text(label, 13, INK, true), marginParams(0, 12, 0, 4));
        Spinner spinner = new Spinner(this);
        ArrayAdapter<String> adapter = new ArrayAdapter<>(this,
                android.R.layout.simple_spinner_item, labels);
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        spinner.setAdapter(adapter);
        spinner.setBackground(drawable(Color.rgb(248, 250, 252), 10));
        parent.addView(spinner, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(48)));
        if (selectedValue != null) {
            for (int i = 0; i < values.length; i++) {
                if (selectedValue.equals(values[i])) {
                    spinner.setSelection(i);
                    break;
                }
            }
        }
        return new SelectField(spinner, values);
    }

    private Button button(String label, boolean primary) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setTextSize(14);
        button.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        button.setTextColor(primary ? Color.WHITE : NAVY);
        button.setPadding(dp(16), dp(7), dp(16), dp(7));
        button.setBackground(drawable(primary ? BLUE : Color.rgb(226, 232, 240), 12));
        return button;
    }

    private void addStat(LinearLayout parent, String label, String value) {
        TextView caption = text(label, 13, MUTED, true);
        parent.addView(caption, marginParams(0, 4, 0, 2));
        parent.addView(text(value, 24, BLUE, true), marginParams(0, 0, 0, 7));
    }

    private void addDivider(LinearLayout parent) {
        View divider = new View(this);
        divider.setBackgroundColor(Color.rgb(226, 232, 240));
        parent.addView(divider, marginParams(0, 11, 0, 10,
                ViewGroup.LayoutParams.MATCH_PARENT, dp(1)));
    }

    private void addEmpty(LinearLayout parent, String message) {
        parent.addView(text(message, 14, MUTED, false), marginParams(0, 12, 0, 3));
    }

    private TextView text(String value, int size, int color, boolean bold) {
        TextView text = new TextView(this);
        text.setText(value == null ? "" : value);
        text.setTextSize(size);
        text.setTextColor(color);
        if (bold) text.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        return text;
    }

    private GradientDrawable drawable(int color, int radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(dp(radius));
        return shape;
    }

    private LinearLayout.LayoutParams marginParams(int left, int top, int right, int bottom) {
        return marginParams(left, top, right, bottom,
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
    }

    private LinearLayout.LayoutParams marginParams(int left, int top, int right, int bottom,
                                                    int width, int height) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(width, height);
        params.setMargins(dp(left), dp(top), dp(right), dp(bottom));
        return params;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private String count(String sql, String... args) {
        List<Map<String, String>> rows = database.query(sql, args);
        return rows.isEmpty() ? "0" : value(rows.get(0), "n");
    }

    private long insertEnrollmentIfMissing(long studentId, long courseId, String year, String status) {
        ContentValues values = new ContentValues();
        values.put("student_id", studentId);
        values.put("course_id", courseId);
        values.put("academic_year", year);
        values.put("status", status);
        database.getWritableDatabase().insertWithOnConflict(
                "enrollments", null, values, SQLiteDatabase.CONFLICT_IGNORE);
        List<Map<String, String>> rows = database.query(
                "SELECT id FROM enrollments WHERE student_id=? AND course_id=? AND academic_year=?",
                String.valueOf(studentId), String.valueOf(courseId), year);
        if (rows.isEmpty()) throw new IllegalStateException("No se pudo crear la matrícula del curso.");
        return Long.parseLong(value(rows.get(0), "id"));
    }

    private JSONObject payload(Object... entries) {
        JSONObject values = new JSONObject();
        try {
            for (int i = 0; i + 1 < entries.length; i += 2) {
                if (entries[i + 1] != null && !entries[i + 1].toString().isEmpty()) {
                    values.put(entries[i].toString(), entries[i + 1]);
                }
            }
            return values;
        } catch (JSONException error) {
            throw new IllegalStateException("No se pudieron preparar los datos de sincronización.", error);
        }
    }

    private void scheduleSyncIfAuthenticated() {
        String accountId = database.getSyncValue("account_remote_id");
        if (user.remoteId > 0 && String.valueOf(user.remoteId).equals(accountId) &&
                database.getSyncValue("access_token") != null) {
            SyncScheduler.schedule(this);
        }
    }

    private String courseYear(String courseId) {
        List<Map<String, String>> rows = database.query(
                "SELECT academic_year FROM courses WHERE id=?", courseId);
        return rows.isEmpty() ? currentYear() : value(rows.get(0), "academic_year");
    }

    private void putOptional(ContentValues values, String key, String value) {
        if (value == null || value.trim().isEmpty()) values.putNull(key);
        else values.put(key, value.trim());
    }

    private String databaseError(RuntimeException error) {
        String message = error.getMessage();
        if (message != null && message.toLowerCase(Locale.ROOT).contains("unique")) {
            return "Ya existe un registro con esos datos.";
        }
        return "No se pudo guardar: " + (message == null ? "error de base de datos." : message);
    }

    private boolean validRut(String rut) {
        String clean = rut.toUpperCase(Locale.ROOT).replaceAll("[.\\-\\s]", "");
        if (!clean.matches("[0-9]{7,8}[0-9K]")) return false;
        String body = clean.substring(0, clean.length() - 1);
        char verifier = clean.charAt(clean.length() - 1);
        int sum = 0;
        int multiplier = 2;
        for (int i = body.length() - 1; i >= 0; i--) {
            sum += Character.digit(body.charAt(i), 10) * multiplier;
            multiplier = multiplier == 7 ? 2 : multiplier + 1;
        }
        int remainder = 11 - (sum % 11);
        char expected = remainder == 11 ? '0' : remainder == 10 ? 'K' :
                Character.forDigit(remainder, 10);
        return expected == verifier;
    }

    private boolean validDate(String value) {
        if (value == null || !value.matches("\\d{4}-\\d{2}-\\d{2}")) return false;
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT);
        format.setLenient(false);
        try {
            Date parsed = format.parse(value);
            return parsed != null && value.equals(format.format(parsed));
        } catch (java.text.ParseException error) {
            return false;
        }
    }

    private String today() {
        return new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).format(new Date());
    }

    private String currentYear() {
        return new SimpleDateFormat("yyyy", Locale.ROOT).format(new Date());
    }

    private String nowTimestamp() {
        return new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.ROOT).format(new Date());
    }

    private int integer(String value) {
        if (value == null || value.isEmpty()) return 0;
        try {
            return Integer.parseInt(value);
        } catch (NumberFormatException ignored) {
            return 0;
        }
    }

    private String value(Map<String, String> row, String key) {
        String value = row.get(key);
        return value == null ? "" : value;
    }

    private String valueOrZero(Map<String, String> row, String key) {
        String value = value(row, key);
        return value.isEmpty() ? "0" : value;
    }

    private String valueOrDash(Map<String, String> row, String key) {
        String value = value(row, key);
        return value.isEmpty() ? "-" : value;
    }

    private String roleName(String role) {
        if ("admin".equals(role)) return "Administrador";
        if ("profesor".equals(role)) return "Profesor";
        return "Estudiante";
    }

    private void toast(String message) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show();
    }

    private final class SelectField {
        final Spinner spinner;
        final String[] values;

        SelectField(Spinner spinner, String[] values) {
            this.spinner = spinner;
            this.values = values;
        }

        String selectedValue() {
            int position = spinner.getSelectedItemPosition();
            return position < 0 || position >= values.length ? "" : values[position];
        }
    }
}
