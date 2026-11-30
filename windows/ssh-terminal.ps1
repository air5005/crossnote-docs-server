function Initialize-TerminalView {
    if ('Crossnote.SshTerminalView' -as [type]) { return }
    $sdk = Join-Path $project 'windows\webview2'
    $arch = if ([Environment]::Is64BitProcess) { 'x64' } else { 'x86' }
    $loader = Join-Path $sdk $arch
    $core = Join-Path $sdk 'Microsoft.Web.WebView2.Core.dll'
    $forms = Join-Path $sdk 'Microsoft.Web.WebView2.WinForms.dll'
    foreach ($path in @($core, $forms, (Join-Path $loader 'WebView2Loader.dll'))) {
        if (-not [IO.File]::Exists($path)) {
            throw '缺少终端组件。请完整解压 Windows 包，并确认 windows\webview2 目录可读。'
        }
    }
    try {
        [void][Reflection.Assembly]::LoadFrom($core)
        [void][Reflection.Assembly]::LoadFrom($forms)
        [Microsoft.Web.WebView2.Core.CoreWebView2Environment]::SetLoaderDllFolderPath($loader)
        $code = [IO.File]::ReadAllText((Join-Path $project 'windows\SshTerminalView.cs'))
        Add-Type -TypeDefinition $code -ReferencedAssemblies @('System.Windows.Forms', 'System.Drawing', $core, $forms) -ErrorAction Stop
    } catch {
        throw '加载终端组件失败。请重新解压 Windows 包，确认已安装 .NET Framework 4.6.2 或更高版本。'
    }
}

function Request-RemoteTerminal {
    $node = Get-SelectedRemoteNode
    if (-not $node.online) { return }
    try { Initialize-TerminalView } catch {
        Set-RemoteMessage $_.Exception.Message $true
        return
    }
    Send-RemoteRequest 'terminal' $null $node.id
}

function Show-RemoteTerminal([string]$address, $node) {
    $ui = $script:remoteUi
    $uri = $null
    if (-not [Uri]::TryCreate($address, [UriKind]::Absolute, [ref]$uri) -or
        $address -cnotmatch '\Ahttp://127\.0\.0\.1:[0-9]{1,5}/#[A-Za-z0-9_-]{43}\z' -or
        -not $node) {
        Set-RemoteMessage '本机终端地址无效。请重新打开终端。' $true
        return
    }
    $page = [Windows.Forms.TabPage]::new()
    try {
        $page.Text = ('SSH · {0}' -f $node.name)
        $page.BackColor = $colors.Background
        $page.Padding = [Windows.Forms.Padding]::new(4)

        $layout = New-Row @(0)
        $layout.RowCount = 2
        [void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', 42))
        [void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100))
        $page.Controls.Add($layout)
        $header = New-Row @(0, 104)
        $endpoint = New-Label ('{0}@{1} · {2}' -f $node.username, $node.host, $node.port)
        $endpoint.AutoEllipsis = $true
        $header.Controls.Add($endpoint, 0, 0)
        $closeTab = New-Button '关闭终端'
        $closeTab.Anchor = 'Right'
        $closeTab.Add_Click({
            $tabs = $script:remoteUi.Tabs
            $active = $tabs.SelectedTab
            if ($active -and $active -ne $script:remoteUi.NodesTab) {
                $tabs.TabPages.Remove($active)
                $active.Dispose()
            }
        })
        $header.Controls.Add($closeTab, 1, 0)
        $layout.Controls.Add($header, 0, 0)

        $profile = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CrossnoteDocsServer\TerminalWebView'
        $view = [Crossnote.SshTerminalView]::new($profile)
        $layout.Controls.Add($view, 0, 1)
        $ui.Tabs.TabPages.Add($page)
        $ui.Tabs.SelectedTab = $page
        [void]$view.OpenAsync($uri)
        Set-RemoteMessage ''
    } catch {
        $ui.Tabs.TabPages.Remove($page)
        $page.Dispose()
        Set-RemoteMessage '无法创建内嵌终端。请检查 Microsoft Edge WebView2 运行时，再重新打开终端。' $true
    }
}
