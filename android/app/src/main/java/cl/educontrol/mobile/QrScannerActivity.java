package cl.educontrol.mobile;

import android.Manifest;
import android.content.ContentValues;
import android.content.pm.PackageManager;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteConstraintException;
import android.graphics.Color;
import android.os.Bundle;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.annotation.NonNull;
import androidx.activity.ComponentActivity;
import androidx.camera.core.CameraSelector;
import androidx.camera.core.ExperimentalGetImage;
import androidx.camera.core.ImageAnalysis;
import androidx.camera.core.ImageProxy;
import androidx.camera.core.Preview;
import androidx.camera.lifecycle.ProcessCameraProvider;
import androidx.camera.view.PreviewView;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.google.common.util.concurrent.ListenableFuture;
import com.google.mlkit.vision.barcode.BarcodeScanner;
import com.google.mlkit.vision.barcode.BarcodeScannerOptions;
import com.google.mlkit.vision.barcode.BarcodeScanning;
import com.google.mlkit.vision.barcode.common.Barcode;
import com.google.mlkit.vision.common.InputImage;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

public final class QrScannerActivity extends ComponentActivity {
    static final String EXTRA_LOCAL_COURSE_ID = "local_course_id";
    static final String EXTRA_REMOTE_COURSE_ID = "remote_course_id";
    static final String EXTRA_ATTENDANCE_DATE = "attendance_date";
    static final String EXTRA_LOCAL_USER_ID = "local_user_id";
    static final String EXTRA_REMOTE_USER_ID = "remote_user_id";

    private static final int CAMERA_PERMISSION_REQUEST = 5201;
    private final AtomicBoolean scanInProgress = new AtomicBoolean(false);
    private final ExecutorService cameraExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService requestExecutor = Executors.newSingleThreadExecutor();
    private LocalDatabase database;
    private BarcodeScanner barcodeScanner;
    private ProcessCameraProvider cameraProvider;
    private PreviewView previewView;
    private TextView statusView;
    private Button confirmButton;
    private Button retryButton;
    private long localCourseId;
    private long remoteCourseId;
    private long localUserId;
    private long remoteUserId;
    private String attendanceDate;
    private long candidateStudentId;
    private String candidateStudentName;
    private String candidateCourseName;

    @Override
    @ExperimentalGetImage
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        localCourseId = getIntent().getLongExtra(EXTRA_LOCAL_COURSE_ID, 0);
        remoteCourseId = getIntent().getLongExtra(EXTRA_REMOTE_COURSE_ID, 0);
        attendanceDate = getIntent().getStringExtra(EXTRA_ATTENDANCE_DATE);
        localUserId = getIntent().getLongExtra(EXTRA_LOCAL_USER_ID, 0);
        remoteUserId = getIntent().getLongExtra(EXTRA_REMOTE_USER_ID, 0);
        if (localCourseId <= 0 || remoteCourseId <= 0 || localUserId <= 0 ||
                remoteUserId <= 0 || attendanceDate == null) {
            Toast.makeText(this, "No se pudo preparar la sesión de asistencia.", Toast.LENGTH_LONG).show();
            finish();
            return;
        }

        database = new LocalDatabase(this);
        BarcodeScannerOptions options = new BarcodeScannerOptions.Builder()
                .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
                .build();
        barcodeScanner = BarcodeScanning.getClient(options);
        renderScreen();
        requestCameraPermission();
    }

    @ExperimentalGetImage
    private void renderScreen() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(16), dp(18), dp(16), dp(18));
        root.setBackgroundColor(Color.rgb(243, 246, 251));

        TextView title = new TextView(this);
        title.setText(R.string.qr_title);
        title.setTextColor(Color.rgb(15, 23, 42));
        title.setTextSize(23);
        title.setGravity(Gravity.CENTER);
        title.setPadding(0, 0, 0, dp(12));
        root.addView(title, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        previewView = new PreviewView(this);
        previewView.setScaleType(PreviewView.ScaleType.FILL_CENTER);
        LinearLayout.LayoutParams previewParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1);
        root.addView(previewView, previewParams);

        statusView = new TextView(this);
        statusView.setText(R.string.qr_scan_instruction);
        statusView.setTextColor(Color.rgb(71, 85, 105));
        statusView.setTextSize(15);
        statusView.setGravity(Gravity.CENTER);
        statusView.setPadding(dp(8), dp(14), dp(8), dp(14));
        root.addView(statusView, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        confirmButton = new Button(this);
        confirmButton.setText(R.string.qr_confirm_attendance);
        confirmButton.setVisibility(View.GONE);
        root.addView(confirmButton, buttonParams());
        confirmButton.setOnClickListener(view -> confirmAttendance());

        retryButton = new Button(this);
        retryButton.setText(R.string.qr_retry);
        retryButton.setVisibility(View.GONE);
        root.addView(retryButton, buttonParams());
        retryButton.setOnClickListener(view -> retryScan());

        Button cancelButton = new Button(this);
        cancelButton.setText(R.string.qr_cancel);
        root.addView(cancelButton, buttonParams());
        cancelButton.setOnClickListener(view -> finish());
        setContentView(root);
    }

    @ExperimentalGetImage
    private void requestCameraPermission() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
                PackageManager.PERMISSION_GRANTED) {
            bindCamera();
        } else {
            ActivityCompat.requestPermissions(this,
                    new String[]{Manifest.permission.CAMERA}, CAMERA_PERMISSION_REQUEST);
        }
    }

    @Override
    @ExperimentalGetImage
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions,
                                           @NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != CAMERA_PERMISSION_REQUEST) return;
        if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            bindCamera();
        } else {
            setStatus("Se necesita permiso de cámara para escanear. Puedes cancelar y registrar manualmente.");
        }
    }

    @ExperimentalGetImage
    private void bindCamera() {
        ListenableFuture<ProcessCameraProvider> providerFuture = ProcessCameraProvider.getInstance(this);
        providerFuture.addListener(() -> {
            try {
                cameraProvider = providerFuture.get();
                Preview preview = new Preview.Builder().build();
                preview.setSurfaceProvider(previewView.getSurfaceProvider());
                ImageAnalysis analysis = new ImageAnalysis.Builder()
                        .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                        .build();
                analysis.setAnalyzer(cameraExecutor, this::analyzeFrame);
                cameraProvider.unbindAll();
                cameraProvider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, preview, analysis);
                setStatus("Apunta la cámara al código QR del estudiante.");
            } catch (Exception error) {
                Log.e("EduControlQr", "No se pudo iniciar la cámara.", error);
                setStatus("No se pudo iniciar la cámara. Puedes cancelar y registrar manualmente.");
            }
        }, ContextCompat.getMainExecutor(this));
    }

    @ExperimentalGetImage
    private void analyzeFrame(ImageProxy imageProxy) {
        if (scanInProgress.get()) {
            imageProxy.close();
            return;
        }
        android.media.Image mediaImage = imageProxy.getImage();
        if (mediaImage == null) {
            imageProxy.close();
            return;
        }
        InputImage inputImage = InputImage.fromMediaImage(
                mediaImage, imageProxy.getImageInfo().getRotationDegrees());
        barcodeScanner.process(inputImage)
                .addOnSuccessListener(barcodes -> {
                    if (barcodes.isEmpty() || !scanInProgress.compareAndSet(false, true)) return;
                    String code = barcodes.get(0).getRawValue();
                    if (code == null) {
                        scanInProgress.set(false);
                        return;
                    }
                    runOnUiThread(() -> {
                        if (cameraProvider != null) cameraProvider.unbindAll();
                        confirmButton.setVisibility(View.GONE);
                        retryButton.setVisibility(View.GONE);
                        setStatus("Validando el código y los permisos del curso...");
                    });
                    requestExecutor.execute(() -> resolveCode(code));
                })
                .addOnFailureListener(error ->
                        Log.w("EduControlQr", "No se pudo leer un fotograma QR.", error))
                .addOnCompleteListener(task -> imageProxy.close());
    }

    private void resolveCode(String code) {
        try {
            JSONObject body = new JSONObject()
                    .put("code", code)
                    .put("course_id", remoteCourseId)
                    .put("attendance_date", attendanceDate);
            JSONObject response = ApiClient.requestAuthenticated(database, "POST",
                    "/api/v1/attendance/qr/resolve", body);
            JSONObject student = response.getJSONObject("student");
            JSONObject course = response.getJSONObject("course");
            long remoteStudentId = student.getLong("id");
            String fullName = student.getString("full_name");
            JSONObject existingAttendance = response.optJSONObject("attendance");
            if (existingAttendance != null) {
                showMessage("Ya existe asistencia para " + fullName + " en esta fecha: " +
                        existingAttendance.optString("status") + ". No se modificará.");
                return;
            }

            List<Map<String, String>> localStudents = database.query(
                    "SELECT s.id FROM students s " +
                            "JOIN enrollments e ON e.student_id=s.id " +
                            "WHERE s.remote_id=? AND e.course_id=? AND e.status='activo' " +
                            "AND s.status='activo' LIMIT 1",
                    String.valueOf(remoteStudentId), String.valueOf(localCourseId));
            if (localStudents.isEmpty()) {
                showMessage("El estudiante no está sincronizado en este curso. Sincroniza e intenta nuevamente.");
                return;
            }
            long studentId = Long.parseLong(localStudents.get(0).get("id"));
            List<Map<String, String>> localAttendance = database.query(
                    "SELECT status FROM attendance WHERE student_id=? AND course_id=? AND attendance_date=?",
                    String.valueOf(studentId), String.valueOf(localCourseId), attendanceDate);
            if (!localAttendance.isEmpty()) {
                showMessage("Ya existe un registro local (" + localAttendance.get(0).get("status") +
                        ") para este estudiante y fecha. No se modificará.");
                return;
            }

            candidateStudentId = studentId;
            candidateStudentName = fullName;
            candidateCourseName = course.optString("name", "curso seleccionado");
            runOnUiThread(() -> {
                setStatus("Estudiante identificado: " + candidateStudentName + "\n" +
                        candidateCourseName + " · " + attendanceDate +
                        "\nAl confirmar se registrará como Presente.");
                confirmButton.setVisibility(View.VISIBLE);
                retryButton.setVisibility(View.GONE);
            });
        } catch (ApiClient.ApiException error) {
            showMessage(error.getMessage());
        } catch (IOException | JSONException | RuntimeException error) {
            Log.e("EduControlQr", "Falló la validación del código QR.", error);
            showMessage("No se pudo validar el QR. Revisa la conexión e intenta nuevamente.");
        }
    }

    private void showMessage(String message) {
        runOnUiThread(() -> {
            setStatus(message);
            confirmButton.setVisibility(View.GONE);
            retryButton.setVisibility(View.VISIBLE);
        });
    }

    @ExperimentalGetImage
    private void retryScan() {
        candidateStudentId = 0;
        candidateStudentName = null;
        scanInProgress.set(false);
        confirmButton.setVisibility(View.GONE);
        retryButton.setVisibility(View.GONE);
        bindCamera();
    }

    private void confirmAttendance() {
        if (candidateStudentId <= 0 || candidateStudentName == null) {
            showMessage("Vuelve a escanear y validar el código del estudiante.");
            return;
        }
        confirmButton.setEnabled(false);
        SQLiteDatabase sql = database.getWritableDatabase();
        sql.beginTransaction();
        boolean saved = false;
        try {
            ContentValues values = new ContentValues();
            values.put("student_id", candidateStudentId);
            values.put("course_id", localCourseId);
            values.put("attendance_date", attendanceDate);
            values.put("status", "Presente");
            values.put("observation", "Registro autorizado mediante código QR");
            values.put("recorded_by", localUserId);
            values.put("created_at", nowTimestamp());
            values.put("updated_at", nowTimestamp());
            long attendanceId = database.insert("attendance", values);
            JSONObject payload = new JSONObject()
                    .put("student_id", candidateStudentId)
                    .put("course_id", localCourseId)
                    .put("attendance_date", attendanceDate)
                    .put("status", "Presente")
                    .put("observation", "Registro autorizado mediante código QR");
            database.queueUpsert("attendance", attendanceId, remoteUserId, payload);
            database.addAudit(localUserId, "attendance", attendanceId, "create",
                    candidateStudentId + ":" + localCourseId + ":Presente:QR");
            sql.setTransactionSuccessful();
            saved = true;
        } catch (SQLiteConstraintException error) {
            confirmButton.setEnabled(true);
            showMessage("Ya existe un registro para el estudiante en este curso y fecha.");
        } catch (RuntimeException | JSONException error) {
            confirmButton.setEnabled(true);
            Log.e("EduControlQr", "No se pudo guardar la asistencia escaneada.", error);
            showMessage("No se pudo guardar el registro. No se modificó la asistencia existente.");
        } finally {
            sql.endTransaction();
        }
        if (saved) {
            SyncScheduler.schedule(this);
            Toast.makeText(this, "Asistencia de " + candidateStudentName + " registrada.", Toast.LENGTH_LONG).show();
            setResult(RESULT_OK);
            finish();
        }
    }

    private String nowTimestamp() {
        return new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.ROOT).format(new Date());
    }

    private void setStatus(String message) {
        statusView.setText(message);
    }

    private LinearLayout.LayoutParams buttonParams() {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(8);
        return params;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    @Override
    protected void onDestroy() {
        if (cameraProvider != null) cameraProvider.unbindAll();
        if (barcodeScanner != null) barcodeScanner.close();
        cameraExecutor.shutdown();
        requestExecutor.shutdown();
        if (database != null) database.close();
        super.onDestroy();
    }
}
