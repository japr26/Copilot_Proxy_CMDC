<#
.SYNOPSIS
    Arranca el proxy Command Code Session ID en esta ventana de consola.

.DESCRIPTION
    Ejecuta Node.js en la misma consola que este script, en primer plano.
    Mientras la ventana este abierta, el proxy sigue escuchando; al cerrar la
    ventana o pulsar Ctrl+C, Node se detiene con ella.

    No registra tareas programadas, servicios ni procesos en segundo plano.

.PARAMETER ListenHost
    Interfaz local de escucha. Por defecto 127.0.0.1 (solo loopback).

.PARAMETER Port
    Puerto local del proxy. Por defecto 8787.

.PARAMETER LogLevel
    Nivel de log del proxy: silent, error, info o debug.

.PARAMETER NodePath
    Ruta opcional a node.exe. Si se omite, se usa node.exe del PATH.

.EXAMPLE
    .\start-proxy.ps1

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\start-proxy.ps1 -Port 8787
#>
[CmdletBinding()]
param(
    [string]$ListenHost = '127.0.0.1',

    [ValidateRange(1, 65535)]
    [int]$Port = 8787,

    [ValidateSet('silent', 'error', 'info', 'debug')]
    [string]$LogLevel = 'info',

    [string]$NodePath = ''
)

$ErrorActionPreference = 'Stop'

if (-not $NodePath) {
    $nodeCommand = Get-Command -Name node.exe -ErrorAction SilentlyContinue
    if (-not $nodeCommand) {
        throw 'No se encontro node.exe en PATH. Instala Node.js 18+ o pasa -NodePath "C:\ruta\a\node.exe".'
    }
    $NodePath = $nodeCommand.Source
}

if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) {
    throw "No existe node.exe en: $NodePath"
}

$proxyScript = Join-Path -Path $PSScriptRoot -ChildPath 'commandcode-session-proxy.mjs'
if (-not (Test-Path -LiteralPath $proxyScript -PathType Leaf)) {
    throw "No existe el script del proxy en: $proxyScript"
}

$NodePath = (Resolve-Path -LiteralPath $NodePath).Path

$previousEnvironment = @{}
foreach ($name in @('PROXY_HOST', 'PROXY_PORT', 'PROXY_LOG_LEVEL')) {
    $previousEnvironment[$name] = [System.Environment]::GetEnvironmentVariable($name, 'Process')
}

$exitCode = 0
try {
    $env:PROXY_HOST = $ListenHost
    $env:PROXY_PORT = "$Port"
    $env:PROXY_LOG_LEVEL = $LogLevel

    Write-Host "[start-proxy] Iniciando proxy en http://${ListenHost}:${Port}/v1"
    Write-Host '[start-proxy] Cierra esta ventana o pulsa Ctrl+C para detenerlo.'

    Push-Location -LiteralPath $PSScriptRoot
    try {
        # Se ejecuta en la misma consola: al cerrar la ventana, Windows termina
        # tambien el proceso de Node que mantiene vivo el proxy.
        & $NodePath $proxyScript
        $exitCode = $LASTEXITCODE
    }
    finally {
        Pop-Location
    }
}
finally {
    foreach ($name in @('PROXY_HOST', 'PROXY_PORT', 'PROXY_LOG_LEVEL')) {
        $value = $previousEnvironment[$name]
        if ($null -eq $value) {
            Remove-Item -Path "Env:$name" -ErrorAction SilentlyContinue
        }
        else {
            Set-Item -Path "Env:$name" -Value $value
        }
    }
}

exit $exitCode
