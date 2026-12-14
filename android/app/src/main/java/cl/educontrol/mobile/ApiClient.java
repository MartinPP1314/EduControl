package cl.educontrol.mobile;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

final class ApiClient {
    private ApiClient() { }

    static JSONObject request(String method, String path, JSONObject body, String accessToken)
            throws IOException, ApiException {
        String baseUrl = BuildConfig.API_BASE_URL.trim();
        if (baseUrl.isEmpty()) throw new IOException("La URL del API no está configurada.");
        URL url = new URL(baseUrl.replaceAll("/+$", "") + path);
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setRequestMethod(method);
        connection.setConnectTimeout(12000);
        connection.setReadTimeout(20000);
        connection.setRequestProperty("Accept", "application/json");
        if (accessToken != null && !accessToken.isEmpty()) {
            connection.setRequestProperty("Authorization", "Bearer " + accessToken);
        }
        if (body != null) {
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            try (OutputStream output = connection.getOutputStream()) {
                output.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
        }

        try {
            int status = connection.getResponseCode();
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            String response = stream == null ? "" : readAll(stream);
            if (status < 200 || status >= 300) {
                JSONObject errorBody;
                try {
                    errorBody = new JSONObject(response);
                } catch (JSONException ignored) {
                    errorBody = new JSONObject();
                }
                throw new ApiException(status, errorBody.optString("error", "api_error"),
                        errorBody.optString("message", "El servidor rechazó la solicitud."), errorBody);
            }
            if (response.isEmpty()) return new JSONObject();
            try {
                return new JSONObject(response);
            } catch (JSONException error) {
                throw new IOException("El servidor devolvió una respuesta inválida.", error);
            }
        } finally {
            connection.disconnect();
        }
    }

    static synchronized JSONObject requestAuthenticated(LocalDatabase database, String method, String path,
                                                        JSONObject body) throws IOException, ApiException {
        String accessToken = database.getSyncValue("access_token");
        String refreshToken = database.getSyncValue("refresh_token");
        if (accessToken == null || refreshToken == null) {
            throw new IOException("Inicia sesión nuevamente para validar el código QR.");
        }
        try {
            return request(method, path, body, accessToken);
        } catch (ApiException error) {
            if (error.statusCode != 401) throw error;
            JSONObject refreshBody;
            try {
                refreshBody = new JSONObject().put("refresh_token", refreshToken);
            } catch (JSONException jsonError) {
                throw new IOException("No se pudo renovar la sesión.", jsonError);
            }
            JSONObject refreshed = request("POST", "/api/v1/auth/refresh", refreshBody, null);
            database.updateApiTokens(refreshed);
            return request(method, path, body, refreshed.optString("access_token"));
        }
    }

    private static String readAll(InputStream input) throws IOException {
        try (InputStream stream = input; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = stream.read(buffer)) != -1) output.write(buffer, 0, count);
            return output.toString(StandardCharsets.UTF_8.name());
        }
    }

    static final class ApiException extends Exception {
        final int statusCode;
        final String code;
        final JSONObject body;

        ApiException(int statusCode, String code, String message, JSONObject body) {
            super(message);
            this.statusCode = statusCode;
            this.code = code;
            this.body = body;
        }
    }
}
