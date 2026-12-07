# Run from a PowerShell terminal. Ctrl+C stops this run's bots.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^lv[12]:\S+$')][string]$InviteCode,
    [ValidateRange(1,9)][int]$Count = 5,
    [string]$ExePath,
    [string]$BaseDir = (Join-Path '.stress-runs' ('run-' + (Get-Date -Format yyyyMMdd-HHmmss))),
    [bool]$Deafen = $true,
    [int]$StartToneHz = 220,
    [ValidateRange(0,2147483647)][int]$StaggerMs = 800,
    [ValidateRange(0,2147483647)][int]$DurationSec = 0,
    [SecureString]$Password
)
$ErrorActionPreference = 'Stop'
if (-not $ExePath) {
    $release = Join-Path $PSScriptRoot '..\src-tauri\target\release'
    foreach ($name in 'rinco.exe','Rinco.exe','lan-voice.exe') {
        $candidate = Join-Path $release $name
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { $ExePath = $candidate; break }
    }
}
if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath -PathType Leaf)) {
    throw 'Rinco executable missing. Run npm run tauri build or supply -ExePath.'
}
$exe = (Resolve-Path -LiteralPath $ExePath).ProviderPath
$root = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BaseDir)
[void][IO.Directory]::CreateDirectory($root)
$children = [Collections.Generic.List[Diagnostics.Process]]::new()
try {
    for ($i = 1; $i -le $Count; $i++) {
        $instance = Join-Path $root ('bot-{0:d2}' -f $i)
        # New directories keep samples and WebView profiles scoped to this run.
        if (Test-Path -LiteralPath $instance) { throw "Instance directory already exists: $instance" }
        $data = [IO.Directory]::CreateDirectory((Join-Path $instance 'data'))
        $profile = [IO.Directory]::CreateDirectory((Join-Path $instance 'webview2'))
        $start = [Diagnostics.ProcessStartInfo]::new()
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.FileName = $exe
        $start.WorkingDirectory = Split-Path -Parent $exe
        $vars = $start.EnvironmentVariables
        $vars['RINCO_DATA_DIR'] = $data.FullName
        $vars['WEBVIEW2_USER_DATA_FOLDER'] = $profile.FullName
        # Permit this unattended WebView to start its Web Audio contexts.
        $vars['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = ($vars['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] + ' --autoplay-policy=no-user-gesture-required').Trim()
        $vars['RINCO_STRESS_AUDIO'] = '1'
        $vars['RINCO_STRESS_TONE_HZ'] = [string]($StartToneHz + 55 * ($i - 1))
        $vars['RINCO_STRESS_INVITE'] = $InviteCode
        $vars['RINCO_STRESS_NICKNAME'] = 'Bot-{0:d2}' -f $i
        $vars['RINCO_STRESS_DEAFEN'] = [string][int]$Deafen
        $vars['RINCO_STRESS_DISABLE_TRAY'] = '1'
        try {
            if ($null -ne $Password) {
                $vars['RINCO_STRESS_PASSWORD'] = [Net.NetworkCredential]::new('', $Password).Password
            }
            $children.Add([Diagnostics.Process]::Start($start))
        } finally {
            $vars.Remove('RINCO_STRESS_PASSWORD')
        }
        Write-Host ('Started Bot-{0:d2} (PID {1})' -f $i, $children[$i-1].Id)
        if ($i -lt $Count -and $StaggerMs) { Start-Sleep -Milliseconds $StaggerMs }
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while (($DurationSec -eq 0 -or $clock.Elapsed.TotalSeconds -lt $DurationSec) -and
           ($children | Where-Object { -not $_.HasExited })) {
        Start-Sleep -Milliseconds 250
    }
} finally {
    # Tray is disabled for these clients. Give WebView2 a normal window close
    # first so it can flush the profile and release its browser subprocesses.
    foreach ($child in $children) {
        try {
            if (-not $child.HasExited) { [void]$child.CloseMainWindow() }
        } catch [InvalidOperationException] { } # Already exited.
    }
    foreach ($child in $children) {
        try {
            if (-not $child.WaitForExit(1500)) {
                & "$env:SystemRoot\System32\taskkill.exe" /PID $child.Id /T /F | Out-Null
                if (-not $child.HasExited) { $child.Kill() }
                [void]$child.WaitForExit(5000)
            }
        } catch { Write-Warning "Cleanup failed for PID $($child.Id): $_" }
        finally { $child.Dispose() }
    }
}
if ($DurationSec -gt 0) {
    & node (Join-Path $PSScriptRoot 'stress-summary.mjs') $root
    if ($LASTEXITCODE -ne 0) { throw 'Stress summary failed.' }
}
