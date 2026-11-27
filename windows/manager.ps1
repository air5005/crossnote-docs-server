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
$script:exitRequested = $null
$script:restartPending = $false
$script:serviceUrl = $null
$script:configReady = $false
$script:logReaders = @{}
$script:logTasks = @{}

function New-Button([string]$text) {
    $button = [Windows.Forms.Button]::new()
    $button.Text = $text
    $button.AutoSize = $true
    $button.MinimumSize = [Drawing.Size]::new(82, 29)
    return $button
}

function New-Label([string]$text) {
    $label = [Windows.Forms.Label]::new()
    $label.Text = $text
    $label.Dock = 'Fill'
    $label.TextAlign = 'MiddleLeft'
    return $label
}

function New-Row([int[]]$widths) {
    $row = [Windows.Forms.TableLayoutPanel]::new()
    $row.Dock = 'Fill'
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
    $bar.WrapContents = $false
    return $bar
}

$form = [Windows.Forms.Form]::new()
$form.Text = 'Crossnote 文档服务'
$form.Font = [Drawing.Font]::new('Microsoft YaHei UI', 9)
$form.StartPosition = 'CenterScreen'
$form.ClientSize = [Drawing.Size]::new(750, 610)
$form.MinimumSize = [Drawing.Size]::new(650, 550)
$form.AutoScaleMode = 'Dpi'

$trayMenu = [Windows.Forms.ContextMenuStrip]::new()
$trayOpen = $trayMenu.Items.Add('打开管理窗口')
$trayExit = $trayMenu.Items.Add('退出')
$trayIcon = [Windows.Forms.NotifyIcon]::new()
$trayIcon.Icon = [Drawing.SystemIcons]::Application
$trayIcon.Text = $form.Text
$trayIcon.ContextMenuStrip = $trayMenu

$layout = New-Row @(0)
$layout.RowCount = 8
$layout.Padding = [Windows.Forms.Padding]::new(18, 12, 18, 15)
foreach ($height in @(49, 42, 39, 38)) {
    [void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', $height))
}
[void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 55))
[void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', 46))
[void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', 27))
[void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 45))
$form.Controls.Add($layout)

$title = New-Label 'Crossnote 文档服务'
$title.Font = [Drawing.Font]::new('Microsoft YaHei UI', [single]17, [Drawing.FontStyle]::Bold)
$titleRow = New-Row @(0, 138)
$minimizeToTray = New-Button '最小化到托盘'
$minimizeToTray.Anchor = 'Right'
$titleRow.Controls.Add($title, 0, 0)
$titleRow.Controls.Add($minimizeToTray, 1, 0)
$layout.Controls.Add($titleRow, 0, 0)

$configRow = New-Row @(81, 0, 107)
$configField = [Windows.Forms.TextBox]::new()
$configField.ReadOnly = $true
$configField.Dock = 'Fill'
$configField.Margin = [Windows.Forms.Padding]::new(3, 8, 3, 3)
$openConfig = New-Button '选择 YAML…'
$configRow.Controls.Add((New-Label '配置文件'), 0, 0)
$configRow.Controls.Add($configField, 1, 0)
$configRow.Controls.Add($openConfig, 2, 0)
$layout.Controls.Add($configRow, 0, 1)

$listenRow = New-Row @(81, 0, 53, 100)
$hostField = [Windows.Forms.TextBox]::new()
$hostField.Dock = 'Fill'
$hostField.Margin = [Windows.Forms.Padding]::new(3, 7, 3, 3)
$portField = [Windows.Forms.NumericUpDown]::new()
$portField.Dock = 'Fill'
$portField.Maximum = 65535
$portField.Margin = [Windows.Forms.Padding]::new(3, 7, 3, 3)
$listenRow.Controls.Add((New-Label '监听地址'), 0, 0)
$listenRow.Controls.Add($hostField, 1, 0)
$listenRow.Controls.Add((New-Label '端口'), 2, 0)
$listenRow.Controls.Add($portField, 3, 0)
$layout.Controls.Add($listenRow, 0, 2)

$directoryRow = New-Row @(81, 0)
$directoryActions = New-Toolbar
$addFolder = New-Button '添加目录…'
$removeFolder = New-Button '移除所选'
$directoryActions.Controls.AddRange(@($addFolder, $removeFolder))
$directoryRow.Controls.Add((New-Label '文档目录'), 0, 0)
$directoryRow.Controls.Add($directoryActions, 1, 0)
$layout.Controls.Add($directoryRow, 0, 3)

$directoryList = [Windows.Forms.ListBox]::new()
$directoryList.Dock = 'Fill'
$directoryList.IntegralHeight = $false
$directoryList.HorizontalScrollbar = $true
$directoryList.SelectionMode = 'MultiExtended'
$layout.Controls.Add($directoryList, 0, 4)

$serviceActions = New-Toolbar
$startService = New-Button '启动服务'
$stopService = New-Button '停止服务'
$applyConfig = New-Button '保存并应用'
$openBrowser = New-Button '打开文档库'
$serviceState = [Windows.Forms.Label]::new()
$serviceState.AutoSize = $true
$serviceState.Margin = [Windows.Forms.Padding]::new(8, 9, 0, 0)
$serviceActions.Controls.AddRange(@($startService, $stopService, $applyConfig, $openBrowser, $serviceState))
$layout.Controls.Add($serviceActions, 0, 5)

$layout.Controls.Add((New-Label '运行日志'), 0, 6)
$log = [Windows.Forms.TextBox]::new()
$log.ReadOnly = $true
$log.Multiline = $true
$log.WordWrap = $false
$log.ScrollBars = 'Both'
$log.Dock = 'Fill'
$layout.Controls.Add($log, 0, 7)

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
    $script:configFile = [IO.Path]::GetFullPath($file)
    $configField.Text = $script:configFile
    $script:configReady = $true
}

function Save-Config {
    if ($directoryList.Items.Count -eq 0) {
        throw '请至少添加一个文档目录。'
    }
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
    $startService.Enabled = $script:configReady -and (-not $script:serviceProcess)
    $stopService.Enabled = ($null -ne $script:serviceProcess) -and (-not $script:exitRequested)
    $applyConfig.Enabled = $script:configReady -and (-not $transition)
    $openBrowser.Enabled = [bool]$script:serviceUrl -and (-not $transition)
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
        if ($name -eq 'out' -and $line.StartsWith('{"event":"listening",')) {
            $info = ConvertFrom-Json -InputObject $line -ErrorAction SilentlyContinue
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
    $process = $script:serviceProcess
    if (-not $process) {
        return
    }
    Read-ServiceLog 'out'
    Read-ServiceLog 'err'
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
    $script:exitRequested = $null
    $script:restartPending = $false
    $script:serviceUrl = $null
    $script:logTasks.Clear()
    $script:logReaders.Clear()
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

$addFolder.Add_Click({
    $dialog = [Windows.Forms.FolderBrowserDialog]::new()
    $dialog.Description = '选择要在文档库中打开的目录'
    try {
        if ($dialog.ShowDialog($form) -eq 'OK') {
            $folder = [IO.Path]::GetFullPath($dialog.SelectedPath)
            if ($folder -notin $directoryList.Items) {
                [void]$directoryList.Items.Add($folder)
            }
        }
    } finally {
        $dialog.Dispose()
    }
})
$removeFolder.Add_Click({
    foreach ($item in @($directoryList.SelectedItems)) {
        $directoryList.Items.Remove($item)
    }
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
    if ($script:serviceUrl) {
        $info = [Diagnostics.ProcessStartInfo]::new($script:serviceUrl)
        $info.UseShellExecute = $true
        try {
            $browserProcess = [Diagnostics.Process]::Start($info)
            if ($browserProcess) { $browserProcess.Dispose() }
        } catch {
            Show-Problem $_.Exception.Message
        }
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
    Show-Problem $_.Exception.Message
}
Set-State '已停止'
$poll.Start()
try {
    [Windows.Forms.Application]::Run($form)
} finally {
    $trayIcon.Visible = $false
    $trayIcon.Dispose()
    $trayMenu.Dispose()
    $poll.Dispose()
    $form.Dispose()
}
