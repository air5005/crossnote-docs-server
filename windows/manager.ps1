Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

[System.Windows.Forms.Application]::EnableVisualStyles()

$project = Split-Path -Parent (Split-Path -Parent $env:CROSSNOTE_MANAGER_SCRIPT)
$utf8 = [System.Text.UTF8Encoding]::new($false)
$script:configFile = $env:CROSSNOTE_MANAGER_CONFIG
if (-not $script:configFile) {
    $script:configFile = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CrossnoteDocsServer\config.yaml'
}
$script:serviceProcess = $null
$script:serviceConfigFile = $null
$script:exitRequested = $null
$script:restartPending = $false
$script:serviceUrl = $null
$script:libraryRequest = $null
$script:configReady = $false
$script:logReaders = @{}
$script:logTasks = @{}
. ([scriptblock]::Create([IO.File]::ReadAllText((Join-Path $project 'windows\remote-manager.ps1'))))

$colors = @{
    Background = '#EDF4F0'
    Surface = '#FFFFFF'
    Field = '#F3F8F5'
    Line = '#CBDCD3'
    Text = '#16382E'
    Muted = '#4D665D'
    Header = '#143D34'
    HeaderButton = '#244E44'
    HeaderHover = '#315E52'
    HeaderLine = '#5C8779'
    HeaderText = '#F0F9F4'
    Primary = '#146E55'
    PrimaryHover = '#0D5F48'
    Pressed = '#D6E8DE'
    Disabled = '#EDF3EF'
    DisabledText = '#61736B'
    Danger = '#A02D38'
    DangerBackground = '#FDF2F2'
    DangerHover = '#F8DEDF'
    DangerLine = '#EBC5C9'
    Running = '#D9F5E4'
    RunningText = '#145A3E'
    Waiting = '#FFF2D4'
    WaitingText = '#735015'
    Log = '#19372F'
    LogText = '#E4F1EB'
}
foreach ($role in @($colors.Keys)) {
    $colors[$role] = [Drawing.ColorTranslator]::FromHtml($colors[$role])
}

$uiFont = [Drawing.Font]::new('Microsoft YaHei UI', [single]9)
$titleFont = [Drawing.Font]::new('Microsoft YaHei UI', [single]17, [Drawing.FontStyle]::Bold)
$sectionFont = [Drawing.Font]::new('Microsoft YaHei UI', [single]10, [Drawing.FontStyle]::Bold)
$fontList = @($uiFont, $titleFont, $sectionFont)

function New-Button([string]$text, [string]$role = 'Default') {
    $button = [Windows.Forms.Button]::new()
    $button.Text = $text
    $button.AutoSize = $true
    $button.MinimumSize = [Drawing.Size]::new(94, 34)
    $button.Margin = [Windows.Forms.Padding]::new(0, 0, 8, 0)
    $button.Padding = [Windows.Forms.Padding]::new(9, 0, 9, 0)
    $button.FlatStyle = 'Flat'
    $button.BackColor = $colors.Surface
    $button.ForeColor = $colors.Text
    $button.FlatAppearance.BorderColor = $colors.Line
    $button.FlatAppearance.MouseOverBackColor = $colors.Field
    $button.FlatAppearance.MouseDownBackColor = $colors.Pressed
    switch ($role) {
        'Primary' {
            $button.BackColor = $colors.Primary
            $button.ForeColor = $colors.Surface
            $button.FlatAppearance.BorderColor = $colors.Primary
            $button.FlatAppearance.MouseOverBackColor = $colors.PrimaryHover
            $button.FlatAppearance.MouseDownBackColor = $colors.Header
        }
        'Danger' {
            $button.BackColor = $colors.DangerBackground
            $button.ForeColor = $colors.Danger
            $button.FlatAppearance.BorderColor = $colors.DangerLine
            $button.FlatAppearance.MouseOverBackColor = $colors.DangerHover
            $button.FlatAppearance.MouseDownBackColor = $colors.DangerLine
        }
        'Header' {
            $button.BackColor = $colors.HeaderButton
            $button.ForeColor = $colors.HeaderText
            $button.FlatAppearance.BorderColor = $colors.HeaderLine
            $button.FlatAppearance.MouseOverBackColor = $colors.HeaderHover
            $button.FlatAppearance.MouseDownBackColor = $colors.Header
        }
    }
    $button.Tag = @{
        Background = $button.BackColor
        Foreground = $button.ForeColor
        Border = $button.FlatAppearance.BorderColor
    }
    $button.Add_EnabledChanged({
        param($control)
        if ($control.Enabled) {
            $control.BackColor = $control.Tag.Background
            $control.ForeColor = $control.Tag.Foreground
            $control.FlatAppearance.BorderColor = $control.Tag.Border
        } else {
            $control.BackColor = $colors.Disabled
            $control.ForeColor = $colors.DisabledText
            $control.FlatAppearance.BorderColor = $colors.Line
        }
    })
    return $button
}

function New-Label([string]$text) {
    $label = [Windows.Forms.Label]::new()
    $label.Text = $text
    $label.Dock = 'Fill'
    $label.TextAlign = 'MiddleLeft'
    $label.Margin = [Windows.Forms.Padding]::new(0)
    return $label
}

function New-Row([int[]]$widths) {
    $row = [Windows.Forms.TableLayoutPanel]::new()
    $row.Dock = 'Fill'
    $row.Margin = [Windows.Forms.Padding]::new(0)
    $row.ColumnCount = $widths.Length
    foreach ($width in $widths) {
        if ($width -eq 0) {
            [void]$row.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
        } else {
            [void]$row.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Absolute', $width))
        }
    }
    return $row
}

function New-Toolbar {
    $bar = [Windows.Forms.FlowLayoutPanel]::new()
    $bar.Dock = 'Fill'
    $bar.Margin = [Windows.Forms.Padding]::new(0)
    $bar.WrapContents = $false
    return $bar
}

function New-Card([int[]]$widths) {
    $card = New-Row $widths
    $card.BackColor = $colors.Surface
    $card.Padding = [Windows.Forms.Padding]::new(14, 7, 14, 12)
    return $card
}

$iconFile = Join-Path $project 'windows\CrossnoteDocs.ico'
$launchFile = Join-Path $project 'CrossnoteDocs.exe'
if (-not [IO.File]::Exists($launchFile)) {
    $launchFile = Join-Path $project 'windows\start.cmd'
}
$taskbarSource = Join-Path $project 'windows\Taskbar.cs'
$form = $null
if ([IO.File]::Exists($taskbarSource)) {
    try {
        if (-not ('CrossnoteDocs.TaskbarForm' -as [type])) {
            Add-Type -TypeDefinition ([IO.File]::ReadAllText($taskbarSource)) `
                -ReferencedAssemblies 'System.Windows.Forms.dll', 'System.Drawing.dll' -ErrorAction Stop
        }
        $form = [CrossnoteDocs.TaskbarForm]::new($iconFile, $launchFile)
    } catch {
        Write-Verbose "无法设置 Crossnote 任务栏标识：$($_.Exception.Message)"
    }
}
if (-not $form) {
    $form = [Windows.Forms.Form]::new()
}
$form.Text = 'Crossnote 文档服务'
$form.Font = $uiFont
$form.ForeColor = $colors.Text
$form.BackColor = $colors.Background
$form.StartPosition = 'CenterScreen'
$form.AutoScaleMode = 'Dpi'
$form.AutoScaleDimensions = [Drawing.SizeF]::new(96, 96)
$form.ClientSize = [Drawing.Size]::new(790, 640)
$form.MinimumSize = [Drawing.Size]::new(650, 580)

$appIcon = [Drawing.SystemIcons]::Application
$loadedIcon = $null
if ([IO.File]::Exists($iconFile)) {
    try {
        $loadedIcon = [Drawing.Icon]::new($iconFile)
        $appIcon = $loadedIcon
    } catch {
        # A missing or invalid optional icon can use the system application icon.
    }
}
$form.Icon = $appIcon
$headerImage = $appIcon.ToBitmap()

$trayMenu = [Windows.Forms.ContextMenuStrip]::new()
$trayMenu.Font = $uiFont
$trayOpen = $trayMenu.Items.Add('打开管理窗口')
$trayExit = $trayMenu.Items.Add('退出')
$trayIcon = [Windows.Forms.NotifyIcon]::new()
$trayIcon.Icon = $appIcon
$trayIcon.Text = $form.Text
$trayIcon.ContextMenuStrip = $trayMenu

$layout = New-Row @(0)
$layout.RowCount = 2
[void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', 78))
[void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100))
$form.Controls.Add($layout)

$titleRow = New-Row @(52, 0, 121, 126)
$titleRow.Name = 'manager-header'
$titleRow.Padding = [Windows.Forms.Padding]::new(20, 0, 18, 0)
$titleRow.BackColor = $colors.Header
$titleRow.ForeColor = $colors.HeaderText
$brand = [Windows.Forms.PictureBox]::new()
$brand.Size = [Drawing.Size]::new(38, 38)
$brand.Anchor = 'Left'
$brand.Margin = [Windows.Forms.Padding]::new(0)
$brand.SizeMode = 'Zoom'
$brand.Image = $headerImage
$title = New-Label $form.Text
$title.Font = $titleFont
$serviceState = New-Label ''
$serviceState.AccessibleName = '服务状态'
$serviceState.TextAlign = 'MiddleCenter'
$serviceState.Font = $sectionFont
$serviceState.Anchor = 'Left, Right'
$serviceState.Height = 34
$serviceState.Margin = [Windows.Forms.Padding]::new(0, 0, 10, 0)
$minimizeToTray = New-Button '最小化到托盘' 'Header'
$minimizeToTray.Anchor = 'Right'
$minimizeToTray.Margin = [Windows.Forms.Padding]::new(0)
$titleRow.Controls.Add($brand, 0, 0)
$titleRow.Controls.Add($title, 1, 0)
$titleRow.Controls.Add($serviceState, 2, 0)
$titleRow.Controls.Add($minimizeToTray, 3, 0)
$layout.Controls.Add($titleRow, 0, 0)

$body = New-Row @(0)
$body.Padding = [Windows.Forms.Padding]::new(18, 14, 18, 16)
$body.RowCount = 4
[void]$body.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', 138))
[void]$body.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 51))
[void]$body.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', 50))
[void]$body.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 49))
$layout.Controls.Add($body, 0, 1)

$settings = New-Card @(0)
$settings.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 10)
$settings.RowCount = 3
[void]$settings.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', 28))
[void]$settings.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', 38))
[void]$settings.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100))
$settingsTitle = New-Label '服务设置'
$settingsTitle.Font = $sectionFont
$settings.Controls.Add($settingsTitle, 0, 0)

$configRow = New-Row @(82, 0, 118)
$configField = [Windows.Forms.TextBox]::new()
$configField.ReadOnly = $true
$configField.BackColor = $colors.Field
$configField.BorderStyle = 'FixedSingle'
$configField.Anchor = 'Left, Right'
$configField.Margin = [Windows.Forms.Padding]::new(0, 0, 10, 0)
$configField.AccessibleName = '配置文件'
$configTooltip = [Windows.Forms.ToolTip]::new()
$configField.Add_TextChanged({
    $configTooltip.SetToolTip($configField, $configField.Text)
})
$openConfig = New-Button '选择 YAML…'
$openConfig.Anchor = 'Left, Right'
$openConfig.Margin = [Windows.Forms.Padding]::new(0)
$configRow.Controls.Add((New-Label '配置文件'), 0, 0)
$configRow.Controls.Add($configField, 1, 0)
$configRow.Controls.Add($openConfig, 2, 0)
$settings.Controls.Add($configRow, 0, 1)

$listenRow = New-Row @(82, 0, 62, 118)
$hostField = [Windows.Forms.TextBox]::new()
$hostField.Anchor = 'Left, Right'
$hostField.BorderStyle = 'FixedSingle'
$hostField.Margin = [Windows.Forms.Padding]::new(0, 0, 16, 0)
$hostField.AccessibleName = '监听地址'
$portField = [Windows.Forms.NumericUpDown]::new()
$portField.Anchor = 'Left, Right'
$portField.BorderStyle = 'FixedSingle'
$portField.Maximum = 65535
$portField.Margin = [Windows.Forms.Padding]::new(0)
$portField.AccessibleName = '端口'
$listenRow.Controls.Add((New-Label '监听地址'), 0, 0)
$listenRow.Controls.Add($hostField, 1, 0)
$listenRow.Controls.Add((New-Label '端口'), 2, 0)
$listenRow.Controls.Add($portField, 3, 0)
$settings.Controls.Add($listenRow, 0, 2)
$body.Controls.Add($settings, 0, 0)

$directories = New-Card @(0)
$directories.RowCount = 2
[void]$directories.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', 42))
[void]$directories.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100))
$directoryRow = New-Row @(92, 0, 86, 80, 100)
$directoryTitle = New-Label '文档目录'
$directoryTitle.Font = $sectionFont
$directoryInput = [Windows.Forms.TextBox]::new()
$directoryInput.AutoCompleteSource = 'FileSystemDirectories'
$directoryInput.AutoCompleteMode = 'Suggest'
$directoryInput.AccessibleName = '本地目录路径'
$directoryInput.Anchor = 'Left, Right'
$configTooltip.SetToolTip($directoryInput, '输入本机目录路径，按 Enter 添加。')
$addTypedFolder = New-Button '添加路径'
$addTypedFolder.Anchor = 'Left, Right'
$addTypedFolder.Enabled = $false
$addFolder = New-Button '浏览…'
$removeFolder = New-Button '移除所选'
$addFolder.Anchor = 'Left, Right'
$removeFolder.Anchor = 'Left, Right'
$removeFolder.Margin = [Windows.Forms.Padding]::new(0)
$directoryRow.Controls.Add($directoryTitle, 0, 0)
$directoryRow.Controls.Add($directoryInput, 1, 0)
$directoryRow.Controls.Add($addTypedFolder, 2, 0)
$directoryRow.Controls.Add($addFolder, 3, 0)
$directoryRow.Controls.Add($removeFolder, 4, 0)
$directories.Controls.Add($directoryRow, 0, 0)

$directoryPane = [Windows.Forms.Panel]::new()
$directoryPane.Dock = 'Fill'
$directoryPane.Margin = [Windows.Forms.Padding]::new(0, 3, 0, 0)
$directoryPane.Padding = [Windows.Forms.Padding]::new(9, 7, 9, 7)
$directoryPane.BackColor = $colors.Field
$directoryList = [Windows.Forms.ListBox]::new()
$directoryList.Dock = 'Fill'
$directoryList.BorderStyle = 'None'
$directoryList.BackColor = $colors.Field
$directoryList.IntegralHeight = $false
$directoryList.HorizontalScrollbar = $true
$directoryList.SelectionMode = 'MultiExtended'
$directoryList.AccessibleName = '已添加的文档目录'
$directoryEmpty = New-Label '可添加本机文档目录，或启动服务后连接远程节点。'
$directoryEmpty.TextAlign = 'MiddleCenter'
$directoryEmpty.ForeColor = $colors.Muted
$directoryPane.Controls.Add($directoryList)
$directoryPane.Controls.Add($directoryEmpty)
$directoryEmpty.BringToFront()
$directories.Controls.Add($directoryPane, 0, 1)
$body.Controls.Add($directories, 0, 1)

$serviceActions = New-Toolbar
$serviceActions.Padding = [Windows.Forms.Padding]::new(0, 8, 0, 0)
$startService = New-Button '启动服务' 'Primary'
$stopService = New-Button '停止服务' 'Danger'
$applyConfig = New-Button '保存并应用'
$openBrowser = New-Button '打开文档库'
$remoteNodes = New-Button '远程节点…'
$remoteNodes.Add_Click({ Show-RemoteManager })
$serviceActions.Controls.AddRange(@($startService, $stopService, $applyConfig, $openBrowser, $remoteNodes))
$body.Controls.Add($serviceActions, 0, 2)

$logs = New-Card @(0)
$logs.RowCount = 2
[void]$logs.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', 31))
[void]$logs.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100))
$logTitle = New-Label '运行日志'
$logTitle.Font = $sectionFont
$logs.Controls.Add($logTitle, 0, 0)
$logPane = [Windows.Forms.Panel]::new()
$logPane.Dock = 'Fill'
$logPane.Margin = [Windows.Forms.Padding]::new(0)
$logPane.Padding = [Windows.Forms.Padding]::new(11, 7, 8, 7)
$logPane.BackColor = $colors.Log
$log = [Windows.Forms.TextBox]::new()
$log.ReadOnly = $true
$log.Multiline = $true
$log.WordWrap = $false
$log.ScrollBars = 'Both'
$log.Dock = 'Fill'
$log.BorderStyle = 'None'
$log.BackColor = $colors.Log
$log.ForeColor = $colors.LogText
$log.AccessibleName = '运行日志'
$logPane.Controls.Add($log)
$logs.Controls.Add($logPane, 0, 1)
$body.Controls.Add($logs, 0, 3)

function Write-Log([string]$message) {
    if ($log.TextLength -gt 75000) {
        $log.Text = $log.Text.Substring($log.TextLength - 60000)
    }
    $log.AppendText($message + [Environment]::NewLine)
}

function Show-Problem([string]$message) {
    Write-Log $message
    [void][Windows.Forms.MessageBox]::Show($form, $message, $form.Text, 'OK', 'Error')
}

function Open-DocumentLibrary([string]$address) {
    if (-not $script:serviceUrl) { return }
    $target = $script:serviceUrl
    $uri = $null
    if ([Uri]::TryCreate($address, [UriKind]::Absolute, [ref]$uri) -and $uri.IsLoopback -and
        $uri.Scheme -eq 'http' -and -not $uri.UserInfo -and -not $uri.Query -and
        $uri.AbsolutePath -ceq '/authorize' -and $uri.Fragment -cmatch '^#[A-Za-z0-9_-]{43}$') {
        $target = $uri.AbsoluteUri
    }
    try {
        $start = [Diagnostics.ProcessStartInfo]::new($target)
        $start.UseShellExecute = $true
        $browserProcess = [Diagnostics.Process]::Start($start)
        if ($browserProcess) { $browserProcess.Dispose() }
    } catch {
        Show-Problem '无法打开默认浏览器。请用浏览器访问运行日志中的文档库地址。'
    }
}

function New-NodeProcess([string]$scriptFile, [string]$arguments) {
    $nodePath = Join-Path $project 'runtime\node.exe'
    if (-not [IO.File]::Exists($nodePath)) {
        $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $node) {
            throw '找不到 Node.js。请使用便携版，或安装 Node.js 22 及以上版本。'
        }
        $nodePath = $node.Source
    }

    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $nodePath
    $info.WorkingDirectory = $project
    $info.Arguments = '"{0}" {1}' -f (Join-Path $project $scriptFile), $arguments
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = $utf8
    $info.StandardErrorEncoding = $utf8
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $info
    return $process
}

function Invoke-Config([string]$command, [string]$file, [string]$json) {
    $process = New-NodeProcess 'windows\config-cli.mjs' ('{0} "{1}"' -f $command, $file)
    try {
        [void]$process.Start()
        $output = $process.StandardOutput.ReadToEndAsync()
        $errors = $process.StandardError.ReadToEndAsync()
        if ($json) {
            $bytes = $utf8.GetBytes($json)
            $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
        }
        $process.StandardInput.Close()
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) {
            throw $errors.GetAwaiter().GetResult().Trim()
        }
        return $output.GetAwaiter().GetResult()
    } finally {
        $process.Dispose()
    }
}

function Update-DirectoryList {
    $empty = $directoryList.Items.Count -eq 0
    $directoryList.Visible = -not $empty
    $directoryEmpty.Visible = $empty
    $removeFolder.Enabled = $directoryList.SelectedItems.Count -gt 0
}

function Show-Config([string]$file) {
    $settings = @{
        host = '127.0.0.1'
        port = 8080
        directories = @()
    }
    if ([IO.File]::Exists($file)) {
        $settings = Invoke-Config 'read' $file | ConvertFrom-Json
    }
    $hostField.Text = $settings.host
    $portField.Value = $settings.port
    $directoryList.Items.Clear()
    foreach ($directory in $settings.directories) {
        [void]$directoryList.Items.Add([string]$directory)
    }
    Update-DirectoryList
    $script:configFile = [IO.Path]::GetFullPath($file)
    $configField.Text = $script:configFile
    $script:configReady = $true
    if ($script:serviceProcess -and -not [string]::Equals($script:serviceConfigFile, $script:configFile, [StringComparison]::OrdinalIgnoreCase)) {
        Write-Log '已选择其他 YAML。点「保存并应用」后即可管理该配置的远程节点。'
    }
}

function Save-Config {
    $settings = @{
        host = $hostField.Text.Trim()
        port = [int]$portField.Value
        directories = @($directoryList.Items | ForEach-Object { [string]$_ })
    }
    foreach ($directory in $settings.directories) {
        if (-not [IO.Directory]::Exists($directory)) {
            throw "无法访问目录：$directory"
        }
    }
    $configDirectory = Split-Path -Parent $script:configFile
    [void][IO.Directory]::CreateDirectory($configDirectory)
    [void](Invoke-Config 'write' $script:configFile ($settings | ConvertTo-Json -Compress))
}

function Set-State([string]$state) {
    $serviceState.Text = $state
    $transition = $state -in @('正在启动', '正在停止', '正在重新启动')
    $serviceState.BackColor = $colors.Field
    $serviceState.ForeColor = $colors.Muted
    if ($state -eq '运行中') {
        $serviceState.BackColor = $colors.Running
        $serviceState.ForeColor = $colors.RunningText
    } elseif ($transition) {
        $serviceState.BackColor = $colors.Waiting
        $serviceState.ForeColor = $colors.WaitingText
    } elseif ($state -in @('停止失败', '服务异常退出')) {
        $serviceState.BackColor = $colors.DangerBackground
        $serviceState.ForeColor = $colors.Danger
    }
    $startService.Enabled = $script:configReady -and (-not $script:serviceProcess)
    $stopService.Enabled = ($null -ne $script:serviceProcess) -and (-not $script:exitRequested)
    $applyConfig.Enabled = $script:configReady -and (-not $transition)
    $openBrowser.Enabled = [bool]$script:serviceUrl -and (-not $transition) -and (-not $script:libraryRequest)
    Update-RemoteAvailability
}

function Start-WebService {
    $process = New-NodeProcess 'src\index.mjs' ('--config "{0}"' -f $script:configFile)
    $process.StartInfo.EnvironmentVariables['CROSSNOTE_MANAGER_STDIN'] = '1'
    try {
        [void]$process.Start()
    } catch {
        $process.Dispose()
        throw
    }
    $script:serviceProcess = $process
    $script:libraryRequest = $null
    $script:serviceConfigFile = $script:configFile
    $script:serviceUrl = $null
    $script:logReaders['out'] = $process.StandardOutput
    $script:logReaders['err'] = $process.StandardError
    foreach ($name in @('out', 'err')) {
        $script:logTasks[$name] = $script:logReaders[$name].ReadLineAsync()
    }
    Write-Log "正在启动，配置文件：$script:configFile"
    Set-State '正在启动'
}

function Request-Stop([bool]$restart) {
    if (-not $script:serviceProcess -or $script:exitRequested) {
        return
    }
    $script:restartPending = $restart
    $script:exitRequested = [DateTime]::UtcNow
    if ($restart) {
        Set-State '正在重新启动'
    } else {
        Set-State '正在停止'
    }
    try {
        $script:serviceProcess.StandardInput.Close()
    } catch {
        Write-Log $_.Exception.Message
    }
}

function Stop-ProcessTree([Diagnostics.Process]$process) {
    if ($process.HasExited) {
        return
    }
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = Join-Path ([Environment]::SystemDirectory) 'taskkill.exe'
    $info.Arguments = '/PID {0} /T /F' -f $process.Id
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $kill = [Diagnostics.Process]::Start($info)
    try {
        [void]$kill.WaitForExit(2000)
    } finally {
        $kill.Dispose()
    }
}

function Read-ServiceLog([string]$name) {
    for ($count = 0; $count -lt 100; $count++) {
        $next = $script:logTasks[$name]
        if (-not $next -or -not $next.IsCompleted) {
            return
        }
        if ($next.IsFaulted -or $next.IsCanceled) {
            $script:logTasks.Remove($name)
            return
        }
        $line = $next.Result
        if ($null -eq $line) {
            $script:logTasks.Remove($name)
            return
        }
        $script:logTasks[$name] = $script:logReaders[$name].ReadLineAsync()
        $info = $null
        if ($name -eq 'out' -and $line.TrimStart().StartsWith('{')) {
            $info = ConvertFrom-Json -InputObject $line -ErrorAction SilentlyContinue
        }
        if ($info.event -eq 'remote-result') {
            if ($script:libraryRequest -and $info.requestId -ceq $script:libraryRequest.Id) {
                $script:libraryRequest = $null
                if (-not $script:exitRequested) {
                    Set-State $serviceState.Text
                    Open-DocumentLibrary $info.result
                }
                continue
            }
            Receive-RemoteResult $info
            continue
        }
        if ($info.event -eq 'listening') {
            $url = $null
            if ([Uri]::TryCreate([string]$info.url, [UriKind]::Absolute, [ref]$url) -and $url.Scheme -eq 'http') {
                $script:serviceUrl = $url.AbsoluteUri
                if (-not $script:exitRequested) {
                    Set-State '运行中'
                }
                continue
            }
        }
        Write-Log $line
    }
}

$poll = [Windows.Forms.Timer]::new()
$poll.Interval = 125
$poll.Add_Tick({
    Check-RemoteRequestTimeout
    $process = $script:serviceProcess
    if (-not $process) {
        return
    }
    Read-ServiceLog 'out'
    Read-ServiceLog 'err'
    if ($script:libraryRequest -and [DateTime]::UtcNow -ge $script:libraryRequest.Deadline) {
        $script:libraryRequest = $null
        if (-not $script:exitRequested -and -not $process.HasExited) {
            Set-State $serviceState.Text
            Open-DocumentLibrary $null
        }
    }
    if (-not $process.HasExited) {
        if ($script:exitRequested -and ([DateTime]::UtcNow - $script:exitRequested).TotalSeconds -ge 4) {
            Stop-ProcessTree $process
            if (-not $process.HasExited) {
                $script:exitRequested = $null
                $script:restartPending = $false
                Write-Log '未能停止 Web 服务，请重试。'
                Set-State '停止失败'
            }
        }
        return
    }

    Read-ServiceLog 'out'
    Read-ServiceLog 'err'
    $status = $process.ExitCode
    $expectedExit = [bool]$script:exitRequested
    $shouldRestart = $script:restartPending
    $script:serviceProcess = $null
    $script:serviceConfigFile = $null
    $script:exitRequested = $null
    $script:restartPending = $false
    $script:serviceUrl = $null
    $script:logTasks.Clear()
    $script:logReaders.Clear()
    Reset-RemoteManager
    $process.Dispose()
    if (-not $expectedExit -and $status -ne 0) {
        Write-Log "Web 服务已退出，退出码 $status。"
        Set-State '服务异常退出'
    } else {
        Set-State '已停止'
    }
    if ($shouldRestart) {
        try {
            Start-WebService
        } catch {
            Show-Problem $_.Exception.Message
        }
    }
})

function Add-LocalDirectory([string]$value) {
    try {
        $value = $value.Trim().Trim('"')
        if ($value -notmatch '^(?:[a-z]:[\\/]|[\\/]{2})' -or -not [IO.Directory]::Exists($value)) {
            throw '请输入可访问的本地目录绝对路径。'
        }
        $folder = [IO.Path]::GetFullPath($value)
        if ($folder.Length -gt [IO.Path]::GetPathRoot($folder).Length) {
            $folder = $folder.TrimEnd('\')
        }
        if ($folder -notin $directoryList.Items) { [void]$directoryList.Items.Add($folder) }
        $directoryInput.Clear()
        Update-DirectoryList
    } catch {
        Show-Problem $_.Exception.Message
    }
}
$directoryInput.Add_TextChanged({ $addTypedFolder.Enabled = [bool]$directoryInput.Text.Trim() })
$directoryInput.Add_KeyDown({
    param($sender, $key)
    if ($key.KeyCode -eq 'Enter' -and $addTypedFolder.Enabled) {
        $key.SuppressKeyPress = $true
        Add-LocalDirectory $directoryInput.Text
    }
})
$addTypedFolder.Add_Click({ Add-LocalDirectory $directoryInput.Text })
$addFolder.Add_Click({
    $dialog = [Windows.Forms.FolderBrowserDialog]::new()
    $dialog.Description = '选择要在文档库中打开的目录'
    try {
        if ($dialog.ShowDialog($form) -eq 'OK') {
            Add-LocalDirectory $dialog.SelectedPath
        }
    } finally {
        $dialog.Dispose()
    }
})
$directoryList.Add_SelectedIndexChanged({
    $removeFolder.Enabled = $directoryList.SelectedItems.Count -gt 0
})
$removeFolder.Add_Click({
    foreach ($item in @($directoryList.SelectedItems)) {
        $directoryList.Items.Remove($item)
    }
    Update-DirectoryList
})
$openConfig.Add_Click({
    $dialog = [Windows.Forms.OpenFileDialog]::new()
    $dialog.Title = '选择 Crossnote 配置'
    $dialog.Filter = 'YAML 文件 (*.yaml;*.yml)|*.yaml;*.yml'
    $dialog.FileName = $script:configFile
    $dialog.CheckFileExists = $false
    $dialog.DefaultExt = 'yaml'
    try {
        if ($dialog.ShowDialog($form) -eq 'OK') {
            Show-Config $dialog.FileName
            Set-State $serviceState.Text
        }
    } catch {
        Show-Problem $_.Exception.Message
    } finally {
        $dialog.Dispose()
    }
})
$startService.Add_Click({
    try {
        Save-Config
        Start-WebService
    } catch {
        Show-Problem $_.Exception.Message
    }
})
$stopService.Add_Click({ Request-Stop $false })
$applyConfig.Add_Click({
    try {
        Save-Config
        Write-Log '已保存 YAML。'
        if ($script:serviceProcess) {
            Write-Log '正在重启 Web 服务以应用更改。'
            Request-Stop $true
        }
    } catch {
        Show-Problem $_.Exception.Message
    }
})
$openBrowser.Add_Click({
    if (-not $script:serviceUrl -or $script:libraryRequest) { return }
    $id = [Guid]::NewGuid().ToString('N')
    $script:libraryRequest = @{ Id = $id; Deadline = [DateTime]::UtcNow.AddSeconds(5) }
    $openBrowser.Enabled = $false
    try {
        $request = @{ requestId = $id; action = 'open-library' } | ConvertTo-Json -Compress
        $bytes = $utf8.GetBytes($request + [char]10)
        $pipe = $script:serviceProcess.StandardInput.BaseStream
        $pipe.Write($bytes, 0, $bytes.Length)
        $pipe.Flush()
    } catch {
        $script:libraryRequest = $null
        Set-State $serviceState.Text
        Open-DocumentLibrary $null
    }
})
function Restore-ManagerWindow {
    $form.Show()
    if ($form.WindowState -eq 'Minimized') {
        $form.WindowState = 'Normal'
    }
    $trayIcon.Visible = $false
    $form.Activate()
}

$minimizeToTray.Add_Click({
    $trayIcon.Visible = $true
    $form.Hide()
})
$trayOpen.Add_Click({ Restore-ManagerWindow })
$trayIcon.Add_DoubleClick({ Restore-ManagerWindow })
$trayExit.Add_Click({ $form.Close() })
$form.Add_FormClosing({
    $poll.Stop()
    if ($script:serviceProcess) {
        Request-Stop $false
        if (-not $script:serviceProcess.WaitForExit(4000)) {
            Stop-ProcessTree $script:serviceProcess
        }
        $script:serviceProcess.Dispose()
    }
})

try {
    Show-Config $script:configFile
} catch {
    $configField.Text = $script:configFile
    $hostField.Text = '127.0.0.1'
    $portField.Value = 8080
    Update-DirectoryList
    Show-Problem $_.Exception.Message
}
Set-State '已停止'
if ($env:CROSSNOTE_MANAGER_START -eq '1' -and $script:configReady) {
    $form.Add_Shown({
        try {
            if (-not [IO.File]::Exists($script:configFile)) {
                throw '请先保存配置文件，再用 --start 启动服务。'
            }
            Start-WebService
        } catch {
            Show-Problem $_.Exception.Message
        }
    })
}
$poll.Start()
try {
    [Windows.Forms.Application]::Run($form)
} finally {
    $trayIcon.Visible = $false
    $trayIcon.Dispose()
    $trayMenu.Dispose()
    $poll.Dispose()
    $configTooltip.Dispose()
    $form.Dispose()
    $headerImage.Dispose()
    if ($loadedIcon) { $loadedIcon.Dispose() }
    foreach ($font in $fontList) { $font.Dispose() }
}
