param(
  [string]$Title = 'DSH',
  [string]$Message = '',
  [string]$Sound = '1',
  [string]$Toast = '1',
  [string]$SoundPath = ''
)
$ErrorActionPreference = 'SilentlyContinue'

# ── 声音 ──
if ($Sound -eq '1') {
  if ($SoundPath -eq '' -or -not (Test-Path $SoundPath)) {
    $candidates = @(
      'C:\Windows\Media\Windows Notify System Generic.wav',
      'C:\Windows\Media\Alarm01.wav',
      'C:\Windows\Media\tada.wav'
    )
    foreach ($c in $candidates) { if (Test-Path $c) { $SoundPath = $c; break } }
  }
  if ($SoundPath -ne '' -and (Test-Path $SoundPath)) {
    try {
      $player = New-Object System.Media.SoundPlayer $SoundPath
      $player.PlaySync()
    } catch { [console]::Beep(880, 400) }
  } else {
    [console]::Beep(880, 400)
  }
}

# ── 视觉提醒（Toast > 气泡 > 仅声音） ──
if ($Toast -eq '1') {
  $burnt = Get-Module -ListAvailable BurntToast -ErrorAction SilentlyContinue
  if ($burnt) {
    Import-Module BurntToast
    New-BurntToastNotification -Text $Title, $Message
  } else {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $icon = New-Object System.Windows.Forms.NotifyIcon
    $icon.Icon = [System.Drawing.SystemIcons]::Information
    $icon.BalloonTipTitle = $Title
    $icon.BalloonTipText = $Message
    $icon.Visible = $true
    $icon.ShowBalloonTip(5000)
    Start-Sleep -Seconds 6
    $icon.Dispose()
  }
}
