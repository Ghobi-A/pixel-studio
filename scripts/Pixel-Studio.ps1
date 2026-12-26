param(
    [ValidateSet('Show', 'Start', 'Install')][string]$Mode = 'Show'
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node.exe).Source

function New-PixelStudioShortcut([string]$Folder, [string]$ShortcutMode) {
    $shortcutPath = Join-Path $Folder 'Pixel Studio.lnk'
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcutPath)
    $shortcut.TargetPath = Join-Path $PSHOME 'powershell.exe'
    $shortcut.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $PSCommandPath + '" -Mode ' + $ShortcutMode
    $shortcut.WorkingDirectory = $repo
    $shortcut.Description = 'Pixel Studio Windows launcher'
    $shortcut.Save()
}

function Start-LauncherCommand([string]$Action) {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $node
    $info.Arguments = "--import tsx scripts/windows-launcher.ts $Action"
    $info.WorkingDirectory = $repo
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardError = $true
    $info.RedirectStandardOutput = $true
    $process = [Diagnostics.Process]::Start($info)
    @{
        Process = $process
        Stdout = $process.StandardOutput.ReadToEndAsync()
        Stderr = $process.StandardError.ReadToEndAsync()
        Action = $Action
    }
}

if ($Mode -eq 'Install') {
    New-PixelStudioShortcut ([Environment]::GetFolderPath('DesktopDirectory')) 'Show'
    return
}
if ($Mode -eq 'Start') {
    $run = Start-LauncherCommand 'start'
    $run.Process.WaitForExit()
    if ($run.Process.ExitCode) { throw $run.Stderr.Result }
    return
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object Windows.Forms.Form
$form.Text = 'Pixel Studio'
$form.ClientSize = New-Object Drawing.Size(535, 237)
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.StartPosition = 'CenterScreen'

function New-Label([int]$Top, [string]$Text) {
    $label = New-Object Windows.Forms.Label
    $label.SetBounds(16, $Top, 501, 28)
    $label.Text = $Text
    $form.Controls.Add($label)
    $label
}

$worker = New-Label 18 'Worker: checking'
$mcp = New-Label 48 'MCP (local stdio): checking'
$queue = New-Label 78 'Generation queue: checking'
$feedback = New-Label 182 ''
$feedback.Height = 49
$startupFolder = [Environment]::GetFolderPath('Startup')
$startupPath = Join-Path $startupFolder 'Pixel Studio.lnk'
$startup = New-Object Windows.Forms.CheckBox
$startup.SetBounds(16, 150, 501, 24)
$startup.Text = 'Start worker when I sign in to Windows'
$startup.Checked = Test-Path -LiteralPath $startupPath
$startup.Add_Click({
    try {
        if ($startup.Checked) { New-PixelStudioShortcut $startupFolder 'Start' }
        elseif (Test-Path -LiteralPath $startupPath) { Remove-Item -LiteralPath $startupPath }
    } catch {
        $startup.Checked = Test-Path -LiteralPath $startupPath
        $feedback.Text = $_.Exception.Message
    }
})
$form.Controls.Add($startup)

$pending = @{}
$buttons = @()
function New-LauncherButton([int]$Left, [string]$Title, [string]$Action) {
    $button = New-Object Windows.Forms.Button
    $button.SetBounds($Left, 109, 120, 29)
    $button.Text = $Title
    $button.Tag = $Action
    $button.Add_Click({
        param($sender, $eventArgs)
        $group = if ($sender.Tag -eq 'web') { 'web' } else { 'control' }
        try {
            if (!$pending.ContainsKey($group)) {
                $pending[$group] = Start-LauncherCommand $sender.Tag
                $feedback.Text = if ($sender.Tag -in @('stop', 'restart')) { 'Waiting for the worker to finish its current job...' } else { 'Starting...' }
                foreach ($item in $buttons) {
                    if (($item.Tag -eq 'web') -eq ($group -eq 'web')) { $item.Enabled = $false }
                }
            }
        } catch { $feedback.Text = $_.Exception.Message }
    })
    $form.Controls.Add($button)
    $button
}
$buttons += New-LauncherButton 16 'Start worker' 'start'
$buttons += New-LauncherButton 143 'Stop worker' 'stop'
$buttons += New-LauncherButton 270 'Restart worker' 'restart'
$buttons += New-LauncherButton 397 'Open web GUI' 'web'

$next = @{ status = [DateTime]::MinValue; probe = [DateTime]::MinValue }
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 350
$timer.Add_Tick({
    foreach ($key in @($pending.Keys)) {
        $run = $pending[$key]
        if (!$run.Process.HasExited) { continue }
        try {
            if ($run.Process.ExitCode) {
                if ($key -eq 'probe') { $mcp.Text = 'MCP (local stdio): unavailable' }
                elseif ($key -eq 'status') {
                    $worker.Text = 'Worker: status unavailable'
                    $queue.Text = 'Generation queue: status unavailable'
                } else {
                    $feedback.Text = ($run.Stderr.Result -split '\r?\n' | Where-Object { $_ -match '^Error:' } | Select-Object -First 1)
                    if (!$feedback.Text) { $feedback.Text = 'Launcher command failed. See the Windows runtime logs.' }
                }
            } elseif ($key -eq 'status') {
                $snapshot = $run.Stdout.Result | ConvertFrom-Json
                $live = @($snapshot.workers | Where-Object { ([DateTimeOffset]::UtcNow - [DateTimeOffset]$_.heartbeat).TotalSeconds -lt 15 })
                $worker.Text = if ($live.Count -gt 1) { "Worker: multiple active workers ($($live.Count))" }
                    elseif ($live.Count -eq 1) {
                        $state = if ($live[0].job) { 'busy' } else { 'idle' }
                        $owner = if ($snapshot.managed) { '' } else { ', legacy' }
                        "Worker: online ($state${owner}, PID $($live[0].pid))"
                    } elseif ($snapshot.managed) { 'Worker: starting or heartbeat stale' }
                    else { 'Worker: stopped' }
                $counts = @{}
                foreach ($row in $snapshot.queue) { $counts[$row.state] = $row.count }
                $queue.Text = 'Generation queue: {0} queued, {1} running, {2} need attention' -f [int]$counts.queued, [int]$counts.running, [int]$counts.needs_attention
            } elseif ($key -eq 'probe') {
                $availability = $run.Stdout.Result | ConvertFrom-Json
                $mcp.Text = if ($availability.mcpAvailable) { 'MCP (local stdio): available' } else { 'MCP (local stdio): unavailable' }
            } else { $feedback.Text = if ($key -eq 'web') { 'Opened the local web GUI.' } else { 'Worker command completed.' } }
        } catch {
            $feedback.Text = $_.Exception.Message
        } finally {
            $run.Process.Dispose()
            $pending.Remove($key)
            foreach ($item in $buttons) {
                if ($key -eq 'web' -and $item.Tag -eq 'web') { $item.Enabled = $true }
                if ($key -eq 'control' -and $item.Tag -ne 'web') { $item.Enabled = $true }
            }
        }
    }
    foreach ($key in @('status', 'probe')) {
        if (!$pending.ContainsKey($key) -and [DateTime]::UtcNow -ge $next[$key]) {
            $next[$key] = [DateTime]::UtcNow.AddSeconds($(if ($key -eq 'status') { 3 } else { 45 }))
            try { $pending[$key] = Start-LauncherCommand $key } catch { $feedback.Text = $_.Exception.Message }
        }
    }
})
$form.Add_FormClosed({ $timer.Stop() })
$timer.Start()
[void]$form.ShowDialog()
