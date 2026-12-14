param(
    [string]$BaseUrl = 'http://127.0.0.1:3001',
    [hashtable]$Passwords = @{}
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http
$BaseUrl = $BaseUrl.TrimEnd('/')
$roles = 'admin', 'profesor', 'estudiante'
$failed = 0

foreach ($role in $roles) {
    $email = "$role@educontrol.cl"
    $password = $Passwords[$role]
    if (!$password) {
        $secret = Read-Host "Contraseña para $email" -AsSecureString
        $password = [pscredential]::new($email, $secret).GetNetworkCredential().Password
    }

    $handler = [System.Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $client = [System.Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(15)
    try {
        $fields = [System.Collections.Generic.Dictionary[string,string]]::new()
        $fields.Add('email', $email)
        $fields.Add('password', $password)
        $form = [System.Net.Http.FormUrlEncodedContent]::new($fields)
        try {
            $login = $client.PostAsync("$BaseUrl/login", $form).GetAwaiter().GetResult()
            if ([int]$login.StatusCode -ne 302 -or [string]$login.Headers.Location -ne '/dashboard') {
                throw "El inicio de sesión devolvió HTTP $([int]$login.StatusCode) y destino $($login.Headers.Location)."
            }
            $dashboard = $client.GetAsync("$BaseUrl/dashboard").GetAwaiter().GetResult()
            if ([int]$dashboard.StatusCode -ne 200) {
                throw "El panel devolvió HTTP $([int]$dashboard.StatusCode)."
            }
        } finally {
            $form.Dispose()
        }

        $logout = $client.GetAsync("$BaseUrl/logout").GetAwaiter().GetResult()
        if ([int]$logout.StatusCode -ne 302 -or [string]$logout.Headers.Location -ne '/login') {
            throw "El cierre de sesión devolvió HTTP $([int]$logout.StatusCode) y destino $($logout.Headers.Location)."
        }
        $closedDashboard = $client.GetAsync("$BaseUrl/dashboard").GetAwaiter().GetResult()
        if ([int]$closedDashboard.StatusCode -ne 302 -or [string]$closedDashboard.Headers.Location -ne '/login') {
            throw 'El panel siguió accesible después de cerrar sesión.'
        }
        Write-Output "$role OK (inicio, panel y cierre de sesión)"
    } catch {
        $failed++
        Write-Warning "$role | $($_.Exception.Message)"
    } finally {
        $client.Dispose()
        $password = $null
    }
}

if ($failed) {
    throw "Fallaron $failed de las 3 comprobaciones de EduControl."
}
