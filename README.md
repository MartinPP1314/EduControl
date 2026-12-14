# EduControl

## Base de datos local y Supabase

Sin `DATABASE_URL`, EduControl crea y usa automáticamente `data/educontrol.db` con SQLite. Al iniciar por primera vez genera el esquema y las credenciales de demostración; los datos quedan guardados localmente.

Para conectar Supabase:

1. Abre el proyecto correcto en Supabase y copia la URI de **Connect → Shared Pooler → Session**. Reemplaza `[YOUR-PASSWORD]` con la contraseña de la base de datos; codifica los caracteres reservados de la contraseña como componentes URL. Guarda la URI en `.env` como `DATABASE_URL`.
2. En **Project Settings → Database → SSL Configuration**, descarga el certificado raíz. Guárdalo como `supabase-ca.crt` en la raíz del proyecto, o configura `SUPABASE_SSL_CERT` en `.env` con la ruta al archivo.
3. Configura en `.env` un `SESSION_SECRET` aleatorio y privado. No compartas ni subas `.env` ni el certificado.

EduControl valida el certificado TLS y el nombre del servidor al conectarse; no desactiva la verificación. La plantilla `.env.example` contiene valores de ejemplo que debes sustituir.

Si usaste una versión anterior de `.env.example`, cambia la contraseña de la base de datos desde Supabase y actualiza `DATABASE_URL` en `.env`.

Antes de iniciar por primera vez con Supabase, importa los registros locales:

```powershell
npm run migrate:supabase
```

La migración crea el esquema y copia usuarios, estudiantes, cursos, matrículas, asistencias, auditoría y alertas en una transacción. Se detiene si las tablas remotas ya tienen registros, para evitar duplicados. La base SQLite se conserva como respaldo.

Antes de desplegar una versión que habilite la sincronización en Supabase,
genera y verifica un respaldo del proyecto. El inicio de la aplicación crea las
tablas y triggers de sincronización si no existen; no se debe aplicar por
primera vez a una base remota sin respaldo.

Inicia la aplicación con:

```powershell
npm start
```

## Despliegue en Cloudflare Containers

En **Workers & Pages**, conecta el Worker `educontrol` al repositorio `MartinPP1314/EduControl` y a la rama `main`. Usa la raíz del repositorio y el comando de despliegue `npm run deploy:cloudflare`. Deja vacío el comando de compilación personalizado. Workers Builds prepara la imagen desde el `Dockerfile`. Cloudflare Containers requiere Workers Paid.

En **Settings → Variables and Secrets**, configura estos valores como secretos del Worker antes de desplegar.

- `DATABASE_URL` con la URI de Supabase **Shared Pooler → Session**.
- `SUPABASE_SSL_CA` con el contenido PEM completo de `supabase-ca.crt`.
- `SESSION_SECRET` con un secreto aleatorio fuerte para este despliegue.

El contenedor usa Supabase para los datos y las sesiones web. La base debe tener un administrador activo. Los registros de arranque se pueden consultar en **Workers & Pages → Containers**. Para comprobar el despliegue, abre `/login` en la URL del Worker.

## Alertas de asistencia

EduControl genera alertas al iniciar con los registros existentes y después de guardar asistencia. El porcentaje considera presentes y atrasados sobre los registros no justificados; un resultado estrictamente menor a 85% genera alerta. Tres estados `Ausente` seguidos en un curso generan una alerta de inasistencia consecutiva. `Justificado`, `Presente` y `Atrasado` no cuentan como ausencia consecutiva; un registro faltante tampoco se interpreta como ausencia.

Los administradores pueden consultar todas las alertas en `/admin/alertas` y cambiar su estado a pendiente, revisada o resuelta. Los profesores pueden consultar, sin modificar estados, únicamente las alertas de sus cursos en `/profesor/alertas`. El historial conserva las alertas resueltas.

Para ejecutar las pruebas automatizadas:

```powershell
npm test
```

Para ejecutar las 20 pruebas unitarias agregadas, usa `npm run test:unit`.
Para ejecutar las 20 pruebas de sistema agregadas, usa `npm run test:system`.
La suite de sistema levanta el servidor local y usa una base SQLite temporal.
En PowerShell, puedes usar `npm.cmd` si la política de ejecución bloquea `npm.ps1`.

## Informes PDF y Excel

En `/reportes`, los administradores pueden consultar todos los cursos y los
profesores solo los cursos que tienen asignados. Desde el informe se pueden
descargar archivos PDF o Excel (.xlsx) de estudiantes, cursos, asistencia por
período, matrículas y atrasos e inasistencias. Los filtros y permisos se vuelven
a validar en el servidor al generar cada archivo.

Configura opcionalmente `ESTABLISHMENT_NAME` en `.env` para incluir el nombre
del establecimiento en los documentos. Los porcentajes consideran presentes y
atrasados sobre asistencias no justificadas; los registros `Justificado` se
informan por separado y no reducen el porcentaje.

## Apoderados

Los administradores pueden crear y editar cuentas de apoderado desde
`/admin/apoderados`, vincularlas con varios estudiantes y desactivar vínculos.
Los apoderados pueden actualizar sus datos personales y consultar, en modo de
solo lectura, la asistencia, matrículas y alertas de estudiantes vinculados
activamente a su cuenta. Las consultas verifican el vínculo también en el
servidor; no se puede acceder a otro estudiante cambiando el identificador de
la URL. No existe registro público de apoderados.

Al iniciar, EduControl actualiza la restricción de roles existente de forma
compatible con los usuarios ya registrados y crea la tabla de vínculos si aún
no existe. Las relaciones desactivadas se conservan para auditoría y no
autorizan consultas.

## Sincronización Web–Android

La API central de Express y la base de datos configurada para EduControl son la
fuente de verdad. Android autentica contra `/api/v1/auth`, descarga una copia
filtrada según el rol y envía los cambios mediante `/api/v1/sync/pull` y
`/api/v1/sync/push`. Los cambios pendientes se guardan en una cola local cifrada
con Android Keystore; WorkManager los reintenta al recuperar la conexión y
actualiza los datos periódicamente. Operaciones repetidas son idempotentes y
los conflictos de versión quedan registrados en el panel de sincronización.

La API debe estar desplegada sobre HTTPS para producción. Configura la URL al
compilar Android:

```powershell
cd android
.\gradlew.bat assembleDebug -PeducontrolApiBaseUrl=https://servidor.example.cl
```

En compilaciones de depuración sin propiedad, el emulador Android usa
`http://10.0.2.2:3000`. Un teléfono físico debe usar una URL accesible desde la
red del dispositivo. No configures una URL HTTP para una compilación de
lanzamiento.

## Aplicación Android

El proyecto Android se encuentra en `android/`. La app nativa guarda usuarios,
cursos, matrículas y asistencias en SQLite dentro del teléfono. Puede seguir
trabajando sin internet; los cambios se sincronizan al reconectarse después de
iniciar sesión con una cuenta del servidor. Cada instalación conserva sus datos
locales existentes; una migración guarda una copia local antes de ampliar el
esquema. Desinstalar la app elimina sus datos locales.

Para compilar la APK de depuración desde PowerShell:

```powershell
cd android
.\gradlew.bat assembleDebug
```

La APK se genera en `android/app/build/outputs/apk/debug/app-debug.apk`. Para
instalarla con un teléfono conectado por USB y con depuración USB habilitada:

```powershell
.\gradlew.bat installDebug
```

La app declara `versionCode 2` / `versionName 1.1` para la siguiente actualización.
Una compilación release necesita la URL HTTPS real del API:

```powershell
.\gradlew.bat assembleRelease -PeducontrolApiBaseUrl=https://api.ejemplo.cl
```

La configuración del proyecto no contiene una clave de firma release; el APK
release resultante no se puede publicar ni usar como actualización de una
instalación firmada hasta que se firme con la misma clave de distribución.

### Registro de asistencia por QR

En **Estudiantes**, un administrador puede emitir o renovar el QR de cada
estudiante y descargarlo como PNG. El código contiene un token opaco, no datos
personales; el servidor conserva su hash y al renovarlo revoca el anterior.
Si se pierde el PNG, hay que emitir un código nuevo.

En Android, un profesor selecciona su curso y la fecha, pulsa **Registrar con
código QR**, concede permiso de cámara, identifica al estudiante y confirma
el registro. Se requiere conexión con la API para validar el token, la
asignación del profesor y la matrícula activa. La confirmación registra
`Presente` mediante la cola de sincronización existente. Si ya hay asistencia
para ese estudiante, curso y fecha, el QR no la sobrescribe; las correcciones
manuales siguen disponibles según los permisos existentes y pueden continuar
trabajando sin conexión.

Las cuentas de demostración no se crean por defecto. Para desarrollo local,
actívalas explícitamente antes de iniciar el servidor:

```powershell
$env:EDUCONTROL_ENABLE_DEMO_USERS = 'true'
npm run dev
```

No uses esa opción en producción: el servidor la rechaza cuando
`NODE_ENV=production`. En un despliegue nuevo, configura temporalmente
`EDUCONTROL_INITIAL_ADMIN_EMAIL`, `EDUCONTROL_INITIAL_ADMIN_PASSWORD`
(mínimo 16 caracteres), `EDUCONTROL_INITIAL_ADMIN_RUT` y
`EDUCONTROL_INITIAL_ADMIN_NAME` para crear el primer administrador. Si quedan
cuentas de demostración con sus contraseñas originales en una base existente,
se desactivan al iniciar sin la opción de demostración. Retira las variables
de aprovisionamiento después del primer inicio.

La APK de depuración sirve para instalar y probar directamente; una publicación
en Google Play requiere una clave de firma de lanzamiento propia.
