<#
.SYNOPSIS
    Registra el proxy como tarea programada al iniciar sesion en Windows.

.DESCRIPTION
    Crea una tarea "CommandCodeSessionProxy" que ejecuta node con
    commandcode-session-proxy.mjs usando rutas absolutas. Por defecto usa el
    node.exe disponible en PATH y el script hermano de esta carpeta deploy\.

.PARAMETER Port
    Puerto local del proxy. Si no es 8787 se lanza a traves de cmd.exe para
    definir PROXY_PORT en el entorno del proceso.

.EXAMPLE
    .\deploy\install-windows-task.ps1 -WhatIf

.EXAMPLE
    .\deploy\install-windows-task.ps1 -Port 8787
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$TaskName = 'CommandCodeSessionProxy',
    [string]$NodePath = '',
    [string]$ScriptPath = '',
    [ValidateRange(1, 65535)]
    [int]$Port = 8787
)

$ErrorActionPreference = 'Stop'

if (-not $NodePath) {
    $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $nodeCommand) {
        throw 'No se encontro node.exe en PATH. Pasa -NodePath "C:\ruta\a\node.exe".'
    }
    $NodePath = $nodeCommand.Source
}

if (-not $ScriptPath) {
    $ScriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'commandcode-session-proxy.mjs'
}

if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) {
    throw "No existe node.exe en: $NodePath"
}
if (-not (Test-Path -LiteralPath $ScriptPath -PathType Leaf)) {
    throw "No existe el script del proxy en: $ScriptPath"
}

$NodePath = (Resolve-Path -LiteralPath $NodePath).Path
$ScriptPath = (Resolve-Path -LiteralPath $ScriptPath).Path
$workingDirectory = Split-Path -Parent $ScriptPath

if ($Port -eq 8787) {
    $action = New-ScheduledTaskAction -Execute $NodePath -Argument "`"$ScriptPath`"" -WorkingDirectory $workingDirectory
}
else {
    $cmdPath = Join-Path $env:SystemRoot 'System32\cmd.exe'
    $arguments = "/c set `"PROXY_PORT=$Port`" && `"$NodePath`" `"$ScriptPath`""
    $action = New-ScheduledTaskAction -Execute $cmdPath -Argument $arguments -WorkingDirectory $workingDirectory
}

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

$description = "Proxy local (127.0.0.1:$Port) que inyecta CommandCode-Session-Id para GitHub Copilot BYOK hacia Command Code."
$target = "$NodePath `"$ScriptPath`" (puerto $Port)"

if ($PSCmdlet.ShouldProcess("Tarea programada '$TaskName': $target", 'Registrar')) {
    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $action `
        -Trigger $trigger `
        -Principal $principal `
        -Settings $settings `
        -Description $description `
        -Force | Out-Null
    Write-Host "Tarea '$TaskName' registrada para $env:USERNAME al iniciar sesion."
    Write-Host "Iniciar ahora:  Start-ScheduledTask -TaskName '$TaskName'"
    Write-Host "Ver estado:     Get-ScheduledTask -TaskName '$TaskName'"
    Write-Host "Desinstalar:    Unregister-ScheduledTask -TaskName '$TaskName' -Confirm:`$false"
}
