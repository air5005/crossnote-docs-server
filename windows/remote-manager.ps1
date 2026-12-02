$script:remoteUi = $null
$script:remotePending = $null

function Test-RemoteManagerReady {
    return [bool]($script:serviceProcess -and $script:serviceUrl -and -not $script:exitRequested -and
        [string]::Equals($script:serviceConfigFile, $script:configFile, [StringComparison]::OrdinalIgnoreCase))
}

function Get-SelectedRemoteNode {
    if ($script:remoteUi.List.SelectedItems.Count) {
        return $script:remoteUi.List.SelectedItems[0].Tag
    }
}

function Test-RemoteSavedPassword($node) {
    return $node -and $node.hasSavedPassword -and -not $script:remoteUi.RejectedPasswords.Contains([string]$node.id)
}

function Set-RemoteMessage([string]$message, [bool]$errorState = $false) {
    if ($script:remoteUi) {
        $script:remoteUi.Status.Text = $message
        $script:remoteUi.Status.ForeColor = if ($errorState) { $colors.Danger } else { $colors.Muted }
    }
}

function Get-RemoteDirectories($node) {
    if ($node -and $node.PSObject.Properties['directories']) {
        foreach ($path in @($node.directories)) {
            if ($path) { [string]$path }
        }
    } elseif ($node.directory) {
        [string]$node.directory
    }
}

function Get-RemoteWritableDirectories($node) {
    foreach ($root in @($node.roots)) {
        if ($root.writable) { [string]$root.path }
    }
}

function Get-RemoteWritableDraft {
    $ui = $script:remoteUi
    foreach ($path in $ui.DirectoryList.Items) {
        if ($ui.WritableDirectories.Contains([string]$path)) { [string]$path }
    }
}

function Test-SameRemoteDirectories([string[]]$left, [string[]]$right) {
    if ($left.Count -ne $right.Count) { return $false }
    for ($index = 0; $index -lt $left.Count; $index++) {
        if ($left[$index] -cne $right[$index]) { return $false }
    }
    return $true
}

function Set-RemoteSuggestions($paths) {
    $ui = $script:remoteUi
    $choices = $ui.Suggestions
    $choices.BeginUpdate()
    try {
        $choices.Items.Clear()
        foreach ($path in @($paths)) {
            if ($path -is [string] -and $path.StartsWith('/')) { [void]$choices.Items.Add($path) }
        }
    } finally {
        $choices.EndUpdate()
    }
    $ui.SuggestionPane.Visible = ($choices.Items.Count -gt 0)
    $ui.DirectoryColumns.SetColumnSpan($ui.DirectoryList, $(if ($choices.Items.Count) { 1 } else { 2 }))
}

function Invalidate-RemoteSuggestions([bool]$cancelPending = $false) {
    $ui = $script:remoteUi
    $ui.SuggestionTimer.Stop()
    $ui.SuggestionRevision++
    Set-RemoteSuggestions @()
    if ($cancelPending -and $script:remotePending -and $script:remotePending.Action -eq 'suggest') {
        Clear-RemoteRequest
        if ($ui.Status.Text -eq '正在查询远程目录…') { Set-RemoteMessage '' }
    }
}

function Reset-RemoteBrowseSession {
    $script:remoteUi.OfflineSuggestions = $false
    Invalidate-RemoteSuggestions $true
    Update-RemoteAvailability
}

function Schedule-RemoteSuggestions {
    $ui = $script:remoteUi
    if (((Get-SelectedRemoteNode).online -or $ui.OfflineSuggestions) -and
        $ui.Directory.Focused -and $ui.Directory.Text.StartsWith('/')) {
        $ui.SuggestionTimer.Start()
    }
}

function Select-RemoteSuggestion {
    $ui = $script:remoteUi
    if ($ui.Suggestions.SelectedIndex -lt 0) { return }
    $path = [string]$ui.Suggestions.SelectedItem
    $ui.Directory.Text = $path
    Invalidate-RemoteSuggestions
    [void]$ui.Directory.Focus()
    $ui.Directory.SelectionStart = $path.Length
}

function Move-RemoteSuggestionSelection([int]$offset) {
    $choices = $script:remoteUi.Suggestions
    $index = $choices.SelectedIndex
    if ($index -lt 0 -and $offset -lt 0) { $index = $choices.Items.Count }
    $choices.SelectedIndex = [Math]::Min($choices.Items.Count - 1, [Math]::Max(0, $index + $offset))
}

function Update-RemoteDirectoryDraft([string]$action) {
    $ui = $script:remoteUi
    $paths = $ui.DirectoryList
    $index = $paths.SelectedIndex
    $path = $ui.Directory.Text
    if ($action -eq 'remove') {
        if ($index -ge 0) {
            [void]$ui.WritableDirectories.Remove([string]$paths.Items[$index])
            $paths.Items.RemoveAt($index)
        }
    } else {
        if (-not $path.StartsWith('/') -or $utf8.GetByteCount($path) -gt 4096) {
            Set-RemoteMessage '请输入以 / 开头的远程目录绝对路径。' $true
            return
        }
        $path = $path.TrimEnd('/')
        if (-not $path) { $path = '/' }
        for ($existing = 0; $existing -lt $paths.Items.Count; $existing++) {
            if ($paths.Items[$existing] -ceq $path -and ($action -ne 'rename' -or $existing -ne $index)) {
                Set-RemoteMessage '列表里已有这个目录。' $true
                return
            }
        }
        if ($action -eq 'rename') {
            if ($index -lt 0) { return }
            if ($paths.Items[$index] -cne $path) {
                [void]$ui.WritableDirectories.Remove([string]$paths.Items[$index])
                [void]$ui.WritableDirectories.Add($path)
            }
            $paths.Items[$index] = $path
        } else {
            [void]$ui.WritableDirectories.Add($path)
            $paths.SelectedIndex = $paths.Items.Add($path)
        }
        [void]$ui.Directory.Focus()
        $ui.Directory.SelectAll()
    }
    Invalidate-RemoteSuggestions
    Set-RemoteMessage '目录列表已修改。已有节点可点「保存目录」，新节点可点「部署并连接」。'
    Update-RemoteAvailability
}

function Save-RemoteDirectoryDraft {
    $node = Get-SelectedRemoteNode
    if ($node) {
        Invalidate-RemoteSuggestions
        Send-RemoteRequest 'directories' @{
            directories = @($script:remoteUi.DirectoryList.Items)
            writableDirectories = @(Get-RemoteWritableDraft)
        } $node.id
    }
}

function Start-RemoteSuggestion([bool]$explicit = $false) {
    $ui = $script:remoteUi
    if (-not $ui) { return }
    $node = Get-SelectedRemoteNode
    $live = $node -and $node.online
    if (-not $live -and -not $explicit -and -not $ui.OfflineSuggestions) { return }
    if (-not $explicit -and (-not $ui.Directory.Focused -or -not $ui.Directory.Text.StartsWith('/'))) { return }
    $prefix = $ui.Directory.Text
    if (-not $prefix) { $prefix = '/' }
    if (-not $prefix.StartsWith('/') -or $utf8.GetByteCount($prefix) -gt 4096) {
        if ($explicit) { Set-RemoteMessage '请输入以 / 开头的远程目录路径。' $true }
        return
    }
    if ($script:remotePending) { return }
    $source = @{
        host = (Get-RemoteIPAddress $ui.Host.Text)
        port = [int]$ui.Port.Value
        username = $ui.Username.Text.Trim()
        directory = $prefix
    }
    if ($node) {
        $source.id = $node.id
        if ($node.fingerprint) { $source.fingerprint = $node.fingerprint }
    } else {
        $fingerprint = Get-RemoteDraftFingerprint $source
        if ($fingerprint) { $source.fingerprint = $fingerprint }
    }
    if (-not $source.host -or -not $source.username -or
        (-not $live -and -not $ui.Password.Text -and -not (Test-RemoteSavedPassword $node))) {
        if ($explicit) { Set-RemoteMessage '请填写 SSH IP 地址、用户名和密码，再浏览目录。' $true }
        return
    }
    if (-not $live -and $ui.Password.TextLength) { $source.password = $ui.Password.Text }
    Send-RemoteRequest 'suggest' $source '' $explicit
}

function Get-RemoteDraftFingerprint([hashtable]$source) {
    $known = $script:remoteUi.DraftFingerprint
    if ($known -and $known.Host -ceq $source.host -and $known.Port -eq $source.port -and
        $known.Username -ceq $source.username) {
        return $known.Fingerprint
    }
}

function Update-RemoteAvailability {
    $ready = Test-RemoteManagerReady
    $remoteNodes.Enabled = $ready
    if (-not $script:remoteUi) { return }

    $ui = $script:remoteUi
    $node = Get-SelectedRemoteNode
    $suggesting = $script:remotePending -and $script:remotePending.Action -eq 'suggest'
    $available = $ready -and (-not $script:remotePending -or $suggesting)
    $connected = $ready -and [bool]$node.online
    $needsNoPassword = $connected -and $ui.Password.TextLength -eq 0
    $saved = Test-RemoteSavedPassword $node
    $ui.List.Enabled = $available
    $ui.New.Enabled = $available
    $ui.Refresh.Enabled = $available
    $ui.Password.Enabled = $available
    $ui.PasswordCue.Visible = $ready -and ($connected -or $saved) -and
        $ui.Password.TextLength -eq 0 -and -not $ui.Password.Focused
    $ui.PasswordHint.Text = if (-not $ready) { '' } elseif ($needsNoPassword) {
        '已连接，无需重输'
    } elseif ($ui.Password.TextLength) { '连接成功后，密码将加密保存到当前 YAML' }
    elseif ($saved) { '密码已保存，可直接重新连接' }
    elseif ($node.hasSavedPassword) { '已保存的密码不可用，请输入新密码' }
    else { '连接时请输入 SSH 密码' }
    $ui.Password.AccessibleDescription = $ui.PasswordHint.Text
    $ui.Deploy.Enabled = $available -and -not $needsNoPassword -and
        ($ui.Password.TextLength -gt 0 -or $saved -or -not $node.hasSavedPassword)
    $ui.Deploy.Text = if ($needsNoPassword) { '已连接' } elseif ($node) { '重新连接' } else { '部署并连接' }
    $ui.Disconnect.Enabled = $available -and [bool]$node.online
    $ui.Remove.Enabled = $available -and [bool]$node
    $ui.Directory.Enabled = $available
    $ui.DirectoryList.Enabled = $available
    $ui.Browse.Enabled = $available -and -not $suggesting
    $ui.AddDirectory.Enabled = $available
    $ui.RenameDirectory.Enabled = $available -and $ui.DirectoryList.SelectedIndex -ge 0
    $ui.RemoveDirectory.Enabled = $ui.RenameDirectory.Enabled
    $ui.DirectoryWritable.Enabled = $ui.RenameDirectory.Enabled
    $selectedPath = [string]$ui.DirectoryList.SelectedItem
    $ui.DirectoryWritable.Checked = -not $selectedPath -or $ui.WritableDirectories.Contains($selectedPath)
    $ui.SaveDirectories.Enabled = $available -and $node -and (
        -not (Test-SameRemoteDirectories @($ui.DirectoryList.Items) @(Get-RemoteDirectories $node)) -or
        -not (Test-SameRemoteDirectories @(Get-RemoteWritableDraft) @(Get-RemoteWritableDirectories $node))
    )
    foreach ($field in @($ui.Name, $ui.Host, $ui.Port, $ui.Username)) {
        $field.Enabled = $available -and (-not $node)
    }
}

function Clear-RemoteRequest {
    if ($script:remotePending -and $script:remotePending.Source) {
        $script:remotePending.Source.Remove('password')
    }
    $script:remotePending = $null
}

function Reset-RemoteManager {
    Clear-RemoteRequest
    if ($script:remoteUi) {
        foreach ($item in $script:remoteUi.List.Items) {
            $item.Tag.online = $false
            $item.SubItems[2].Text = '未连接'
        }
        $script:remoteUi.Password.Clear()
        Reset-RemoteBrowseSession
        Set-RemoteMessage '本地文档服务已停止。请启动服务后重新打开节点管理。' $true
    }
    Update-RemoteAvailability
}

function Check-RemoteRequestTimeout {
    if ($script:remotePending -and [DateTime]::UtcNow -ge $script:remotePending.Deadline) {
        $showError = $script:remotePending.Action -ne 'suggest' -or $script:remotePending.Explicit
        if ($script:remotePending.Action -eq 'suggest' -and $script:remoteUi) {
            $script:remoteUi.OfflineSuggestions = $false
            $script:remoteUi.SuggestionTimer.Stop()
        }
        Clear-RemoteRequest
        if ($showError) { Set-RemoteMessage '等待操作结果超时。请刷新列表查看节点状态。' $true }
        Update-RemoteAvailability
    }
}

function Send-RemoteRequest([string]$action, [hashtable]$source, [string]$id, [bool]$explicit = $true) {
    if (-not (Test-RemoteManagerReady) -or ($script:remotePending -and $script:remotePending.Action -ne 'suggest')) {
        if ($source) { $source.Remove('password') }
        return
    }
    Clear-RemoteRequest
    $requestId = [Guid]::NewGuid().ToString('N')
    $data = @{ action = $action; requestId = $requestId }
    if ($source) { $data.source = $source }
    if ($id) { $data.id = $id }
    $script:remotePending = @{
        Id = $requestId
        Action = $action
        Source = $source
        Target = $id
        Explicit = $explicit
        UsesSavedPassword = $source -and $source.id -and -not $source.ContainsKey('password') -and
            ($action -eq 'deploy' -or ($action -eq 'suggest' -and -not (Get-SelectedRemoteNode).online))
        SuggestionRevision = $script:remoteUi.SuggestionRevision
        Deadline = if ($action -eq 'suggest') { [DateTime]::UtcNow.AddSeconds(30) } else { [DateTime]::UtcNow.AddMinutes(5) }
    }
    if ($explicit) { Set-RemoteMessage $(if ($action -eq 'suggest') { '正在查询远程目录…' } else { '正在处理，请稍候…' }) }
    Update-RemoteAvailability
    $bytes = $null
    try {
        $bytes = $utf8.GetBytes(($data | ConvertTo-Json -Compress -Depth 4) + "`n")
        $stream = $script:serviceProcess.StandardInput.BaseStream
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush()
    } catch {
        Clear-RemoteRequest
        if ($explicit) { Set-RemoteMessage '无法向本地文档服务发送请求。' $true }
        Update-RemoteAvailability
    } finally {
        if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
    }
}

function Fill-RemoteFields($node) {
    $ui = $script:remoteUi
    $ui.Name.Text = [string]$node.name
    $ui.Host.Text = [string]$node.host
    $ui.Port.Value = if ($node) { [Math]::Min(65535, [Math]::Max(1, [int]$node.port)) } else { 22 }
    $ui.Username.Text = [string]$node.username
    $ui.Directory.Clear()
    $ui.WritableDirectories.Clear()
    foreach ($path in @(Get-RemoteWritableDirectories $node)) { [void]$ui.WritableDirectories.Add($path) }
    $ui.DirectoryList.Items.Clear()
    foreach ($path in @(Get-RemoteDirectories $node)) { [void]$ui.DirectoryList.Items.Add($path) }
    $ui.Password.Clear()
    $ui.DraftFingerprint = $null
    Reset-RemoteBrowseSession
}

function Set-RemoteRows($nodes, [string]$selectedId, [bool]$keepDraft = $false) {
    $priorId = [string](Get-SelectedRemoteNode).id
    $ui = $script:remoteUi
    $priorPath = [string]$ui.DirectoryList.SelectedItem
    $list = $ui.List
    $ui.Updating = $true
    $list.BeginUpdate()
    try {
        $list.Items.Clear()
        foreach ($node in @($nodes)) {
            if (-not $node) { continue }
            $item = [Windows.Forms.ListViewItem]::new([string]$node.name)
            [void]$item.SubItems.Add(('{0} · {1}' -f $node.host, $node.port))
            [void]$item.SubItems.Add($(if ($node.online) { '已连接' } else { '未连接' }))
            [void]$item.SubItems.Add((@(Get-RemoteDirectories $node) -join '；'))
            $item.Tag = $node
            [void]$list.Items.Add($item)
            if ($node.id -eq $selectedId) {
                $item.Selected = $true
                $item.EnsureVisible()
            }
        }
    } finally {
        $list.EndUpdate()
        $ui.Updating = $false
    }
    $selection = Get-SelectedRemoteNode
    if (-not $keepDraft -or [string]$selection.id -cne $priorId) {
        Fill-RemoteFields $selection
        if ($selection -and [string]$selection.id -ceq $priorId -and $priorPath) {
            $ui.DirectoryList.SelectedIndex = $ui.DirectoryList.Items.IndexOf($priorPath)
        }
    }
}

function Confirm-RemoteHostFingerprint([string]$address, [string]$fingerprint) {
    $prompt = "请通过服务器管理员或其他可信渠道核对 $address 的 SSH 指纹。`n`n$fingerprint`n`n仅在指纹完全一致时选择「是」。"
    $answer = [Windows.Forms.MessageBox]::Show(
        $script:remoteUi.Dialog, $prompt, '确认远程服务器身份', 'YesNo', 'Warning', 'Button2')
    return ($answer -eq 'Yes')
}

function Receive-RemoteResult($response) {
    $ui = $script:remoteUi
    $pending = $script:remotePending
    if (-not $ui -or -not $pending -or $response.requestId -ne $pending.Id) { return }
    $suggestion = $pending.Action -eq 'suggest'
    $stale = $suggestion -and $pending.SuggestionRevision -ne $ui.SuggestionRevision
    $usedPassword = $suggestion -and ($pending.Source.password -or $pending.UsesSavedPassword)
    $authenticationFailed = -not $response.ok -and $response.code -in @('SSH_AUTH_FAILED', 'REMOTE_PASSWORD_DECRYPT')
    if ($authenticationFailed -and $pending.UsesSavedPassword) {
        [void]$ui.RejectedPasswords.Add([string]$pending.Source.id)
    }
    $pauseBrowse = $usedPassword -and -not $response.ok -and
        ($authenticationFailed -or $response.code -in @('HOST_KEY_CHANGED', 'HOST_KEY_REQUIRED'))
    if ($pauseBrowse) {
        $ui.OfflineSuggestions = $false
        $ui.SuggestionTimer.Stop()
    }

    if (-not $stale -and -not $response.ok -and $response.code -eq 'HOST_KEY_REQUIRED' -and
        $pending.Explicit -and $pending.Source -and -not $pending.Source.fingerprint -and
        [string]$response.fingerprint -cmatch '\ASHA256:[A-Za-z0-9+/]{43}\z') {
        $confirmed = Confirm-RemoteHostFingerprint $pending.Source.host $response.fingerprint
        if ($script:remotePending -ne $pending) { return }
        if ($confirmed) {
            $pending.Source.fingerprint = [string]$response.fingerprint
            $script:remotePending = $null
            Send-RemoteRequest $pending.Action $pending.Source $pending.Target $pending.Explicit
            return
        }
        Clear-RemoteRequest
        Set-RemoteMessage '已取消远程连接。'
        Update-RemoteAvailability
        return
    }

    $message = [string]$response.error
    if ($authenticationFailed -and $pending.UsesSavedPassword) {
        $message = '无法使用已保存的密码。请输入 SSH 密码并重新连接。'
    }
    if ($pending.Source -and $pending.Source.password) {
        $message = $message.Replace($pending.Source.password, '••••')
    }
    Clear-RemoteRequest
    if ($suggestion -and $response.ok) {
        if ($usedPassword -and $pending.Explicit) { $ui.OfflineSuggestions = $true }
        if (-not $pending.Source.id -and $pending.Source.fingerprint) {
            $ui.DraftFingerprint = @{
                Host = $pending.Source.host; Port = $pending.Source.port
                Username = $pending.Source.username; Fingerprint = $pending.Source.fingerprint
            }
        }
    }
    if ($stale) {
        if ($pauseBrowse) { Set-RemoteMessage '已暂停自动浏览，请核对 SSH 凭据后点「浏览目录…」。' $true }
        elseif ($ui.Status.Text -eq '正在查询远程目录…') { Set-RemoteMessage '' }
        Schedule-RemoteSuggestions
        Update-RemoteAvailability
        return
    }
    if (-not $response.ok) {
        if (-not $message) { $message = '远程节点操作失败。' }
        if ($pending.Explicit -or $pauseBrowse) { Set-RemoteMessage $message $true }
        Update-RemoteAvailability
        return
    }

    if ($suggestion) {
        Set-RemoteSuggestions $response.result
        if ($pending.Explicit) {
            $message = if ($ui.Suggestions.Items.Count) {
                '请选择建议，或继续输入目录。'
            } else {
                '没有匹配的远程目录。'
            }
            Set-RemoteMessage $message
        }
        Update-RemoteAvailability
        return
    }

    $selected = (Get-SelectedRemoteNode).id
    if ($pending.Action -eq 'deploy' -and $pending.Source) {
        if ($pending.Source.id) { [void]$ui.RejectedPasswords.Remove([string]$pending.Source.id) }
        foreach ($node in @($response.result)) {
            if (($pending.Source.id -and $node.id -eq $pending.Source.id) -or
                ($node.host -eq $pending.Source.host -and $node.port -eq $pending.Source.port -and
                 $node.username -eq $pending.Source.username -and
                 (Test-SameRemoteDirectories @(Get-RemoteDirectories $node) $pending.Source.directories))) {
                $selected = $node.id
                break
            }
        }
    }
    Set-RemoteRows $response.result $selected ($pending.Action -in @('list', 'disconnect'))
    $message = switch ($pending.Action) {
        'deploy' { '远程节点已连接。' }
        'directories' { '已保存远程文档目录。' }
        'disconnect' { '已断开远程节点。' }
        'remove' { '已移除远程节点。' }
        default { if ($ui.List.Items.Count) { '节点列表已更新。' } else { '暂无远程节点。请填写连接信息。' } }
    }
    Set-RemoteMessage $message
    Update-RemoteAvailability
}

function Get-RemoteIPAddress([string]$text) {
    $value = $text.Trim()
    if ($value.StartsWith('[') -and $value.EndsWith(']')) {
        $value = $value.Substring(1, $value.Length - 2)
    }
    $address = $null
    if ($value.Contains('%') -or -not [Net.IPAddress]::TryParse($value, [ref]$address)) { return }
    if ($address.AddressFamily -eq 'InterNetwork' -and $address.ToString() -cne $value) { return }
    if ($address.IsIPv4MappedToIPv6) { $address = $address.MapToIPv4() }
    return $address.ToString()
}

function Start-RemoteDeployment {
    $ui = $script:remoteUi
    $node = Get-SelectedRemoteNode
    $address = Get-RemoteIPAddress $ui.Host.Text
    if (-not $ui.Name.Text.Trim() -or -not $address -or -not $ui.Username.Text.Trim() -or
        (-not $ui.Password.Text -and -not (Test-RemoteSavedPassword $node))) {
        Set-RemoteMessage '请填写名称、SSH IP 地址（IPv4 或 IPv6）、用户名和密码。' $true
        return
    }
    if (-not $node -and -not $ui.DirectoryList.Items.Count) {
        Set-RemoteMessage '请至少添加一个远程文档目录。' $true
        return
    }
    $source = @{
        name = $ui.Name.Text.Trim()
        host = $address
        port = [int]$ui.Port.Value
        username = $ui.Username.Text.Trim()
        directories = @($ui.DirectoryList.Items)
        writableDirectories = @(Get-RemoteWritableDraft)
    }
    if ($ui.Password.TextLength) { $source.password = $ui.Password.Text }
    if ($node) {
        $source.id = $node.id
        if ($node.fingerprint) { $source.fingerprint = $node.fingerprint }
    } else {
        $fingerprint = Get-RemoteDraftFingerprint $source
        if ($fingerprint) { $source.fingerprint = $fingerprint }
    }
    Invalidate-RemoteSuggestions
    $ui.Password.Clear()
    Send-RemoteRequest 'deploy' $source
}

function Add-RemoteField($layout, [string]$label, $field, [int]$column, [int]$row) {
    $field.Anchor = 'Left, Right'
    $field.Margin = [Windows.Forms.Padding]::new(0, 0, 12, 0)
    $field.AccessibleName = $label
    $layout.Controls.Add((New-Label $label), $column, $row)
    $layout.Controls.Add($field, $column + 1, $row)
}

function Show-RemoteManager {
    if (-not (Test-RemoteManagerReady)) { return }
    $dialog = [Windows.Forms.Form]::new()
    $dialog.Text = '远程节点'
    $dialog.Font = $uiFont
    $dialog.BackColor = $colors.Background
    $dialog.ForeColor = $colors.Text
    $dialog.Icon = $appIcon
    $dialog.StartPosition = 'CenterParent'
    $dialog.ShowInTaskbar = $false
    $dialog.AutoScaleMode = 'Dpi'
    $dialog.AutoScaleDimensions = [Drawing.SizeF]::new(96, 96)
    $dialog.ClientSize = [Drawing.Size]::new(830, 640)
    $dialog.MinimumSize = [Drawing.Size]::new(720, 610)

    $layout = New-Row @(0)
    $layout.Padding = [Windows.Forms.Padding]::new(16, 12, 16, 12)
    $layout.RowCount = 6
    foreach ($height in @(42, 132, 102, 0, 44, 38)) {
        if ($height) {
            [void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', $height))
        } else {
            [void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100))
        }
    }
    $dialog.Controls.Add($layout)

    $new = New-Button '新建节点'
    $refresh = New-Button '刷新列表'
    $toolbar = New-Toolbar
    $toolbar.Controls.AddRange(@($new, $refresh))
    $layout.Controls.Add($toolbar, 0, 0)

    $list = [Windows.Forms.ListView]::new()
    $list.Dock = 'Fill'
    $list.View = 'Details'
    $list.FullRowSelect = $true
    $list.HideSelection = $false
    $list.MultiSelect = $false
    $list.HeaderStyle = 'Nonclickable'
    $list.AccessibleName = '远程节点列表'
    [void]$list.Columns.Add('节点名称', 142)
    [void]$list.Columns.Add('SSH IP 地址与端口', 185)
    [void]$list.Columns.Add('连接状态', 94)
    [void]$list.Columns.Add('远程文档目录', 218)
    $layout.Controls.Add($list, 0, 1)

    $fields = New-Row @(108, 0, 104, 0)
    $fields.RowCount = 3
    foreach ($index in (1..3)) {
        [void]$fields.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 33))
    }
    $name = [Windows.Forms.TextBox]::new()
    $name.MaxLength = 128
    $hostName = [Windows.Forms.TextBox]::new()
    $hostName.MaxLength = 64
    $port = [Windows.Forms.NumericUpDown]::new()
    $port.Minimum = 1
    $port.Maximum = 65535
    $port.Value = 22
    $username = [Windows.Forms.TextBox]::new()
    $username.MaxLength = 128
    $password = [Windows.Forms.TextBox]::new()
    $password.UseSystemPasswordChar = $true
    $password.MaxLength = 1024
    # The cue represents a live connection or a stored password. Only typed text is submitted.
    $passwordCue = New-Label '******'
    $passwordCue.BackColor = $password.BackColor
    $passwordCue.ForeColor = $colors.Muted
    $passwordCue.Cursor = [Windows.Forms.Cursors]::IBeam
    $passwordCue.Visible = $false
    $password.Controls.Add($passwordCue)
    $passwordHint = New-Label ''
    $passwordHint.ForeColor = $colors.Muted
    Add-RemoteField $fields '节点名称' $name 0 0
    Add-RemoteField $fields 'SSH IP 地址' $hostName 2 0
    Add-RemoteField $fields 'SSH 端口' $port 0 1
    Add-RemoteField $fields 'SSH 用户名' $username 2 1
    Add-RemoteField $fields 'SSH 密码' $password 0 2
    $fields.Controls.Add($passwordHint, 2, 2)
    $fields.SetColumnSpan($passwordHint, 2)
    $layout.Controls.Add($fields, 0, 2)

    $directoryEditor = New-Row @(0)
    $directoryEditor.RowCount = 3
    [void]$directoryEditor.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', 36))
    [void]$directoryEditor.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', 40))
    [void]$directoryEditor.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100))

    $directoryInput = New-Row @(108, 0, 124)
    $directory = [Windows.Forms.TextBox]::new()
    $directory.MaxLength = 4096
    Add-RemoteField $directoryInput '远程目录路径' $directory 0 0
    $browse = New-Button '浏览目录…'
    $browse.Anchor = 'Left, Right'
    $directoryInput.Controls.Add($browse, 2, 0)
    $directoryEditor.Controls.Add($directoryInput, 0, 0)

    $addDirectory = New-Button '添加目录'
    $renameDirectory = New-Button '修改所选'
    $removeDirectory = New-Button '移除所选'
    $saveDirectories = New-Button '保存目录' 'Primary'
    $directoryWritable = [Windows.Forms.CheckBox]::new()
    $directoryWritable.Text = '允许编辑所选目录的文件'
    $directoryWritable.AccessibleName = $directoryWritable.Text
    $directoryWritable.AutoSize = $true
    $directoryWritable.Margin = [Windows.Forms.Padding]::new(4, 8, 0, 0)
    $directoryWritable.Enabled = $false
    $directoryWritable.Checked = $true
    $pathActions = New-Toolbar
    $pathActions.Controls.AddRange(@($addDirectory, $renameDirectory, $removeDirectory, $saveDirectories, $directoryWritable))
    $directoryEditor.Controls.Add($pathActions, 0, 1)

    $directoryColumns = New-Row @(0, 0)
    $pathList = [Windows.Forms.ListBox]::new()
    $pathList.Dock = 'Fill'
    $pathList.IntegralHeight = $false
    $pathList.HorizontalScrollbar = $true
    $pathList.AccessibleName = '待保存的远程文档目录'
    $directoryColumns.Controls.Add($pathList, 0, 0)

    $suggestionPane = New-Row @(0)
    $suggestionPane.RowCount = 2
    [void]$suggestionPane.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', 24))
    [void]$suggestionPane.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100))
    $suggestionPane.Controls.Add((New-Label '远程目录建议'), 0, 0)
    $suggestions = [Windows.Forms.ListBox]::new()
    $suggestions.Dock = 'Fill'
    $suggestions.IntegralHeight = $false
    $suggestions.HorizontalScrollbar = $true
    $suggestions.AccessibleName = '远程目录建议'
    $suggestionPane.Controls.Add($suggestions, 0, 1)
    $suggestionPane.Visible = $false
    $directoryColumns.Controls.Add($suggestionPane, 1, 0)
    $directoryColumns.SetColumnSpan($pathList, 2)
    $directoryEditor.Controls.Add($directoryColumns, 0, 2)
    $layout.Controls.Add($directoryEditor, 0, 3)

    $suggestionTimer = [Windows.Forms.Timer]::new()
    $suggestionTimer.Interval = 350

    $deploy = New-Button '部署并连接' 'Primary'
    $disconnect = New-Button '断开连接'
    $remove = New-Button '移除节点' 'Danger'
    $close = New-Button '关闭'
    $close.DialogResult = 'Cancel'
    $dialog.CancelButton = $close
    $actions = New-Toolbar
    $actions.Padding = [Windows.Forms.Padding]::new(0, 4, 0, 0)
    $actions.Controls.AddRange(@($deploy, $disconnect, $remove, $close))
    $layout.Controls.Add($actions, 0, 4)

    $status = New-Label ''
    $status.AutoEllipsis = $true
    $layout.Controls.Add($status, 0, 5)
    $script:remoteUi = @{
        Dialog = $dialog; List = $list; Status = $status; Updating = $false
        Name = $name; Host = $hostName; Port = $port; Username = $username
        Password = $password; Directory = $directory; New = $new; Refresh = $refresh
        PasswordCue = $passwordCue; PasswordHint = $passwordHint
        DirectoryList = $pathList; DirectoryColumns = $directoryColumns; SuggestionPane = $suggestionPane
        DirectoryWritable = $directoryWritable; WritableDirectories = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        Suggestions = $suggestions; SuggestionTimer = $suggestionTimer; SuggestionRevision = 0
        DraftFingerprint = $null; OfflineSuggestions = $false
        RejectedPasswords = [Collections.Generic.HashSet[string]]::new()
        Browse = $browse; AddDirectory = $addDirectory; RenameDirectory = $renameDirectory
        RemoveDirectory = $removeDirectory; SaveDirectories = $saveDirectories
        Deploy = $deploy; Disconnect = $disconnect; Remove = $remove
    }

    $list.Add_SelectedIndexChanged({
        if ($script:remoteUi -and -not $script:remoteUi.Updating) {
            Fill-RemoteFields (Get-SelectedRemoteNode)
        }
    })
    $new.Add_Click({
        $script:remoteUi.List.SelectedItems.Clear()
        Fill-RemoteFields $null
        Set-RemoteMessage '请填写远程服务器上的文档目录。'
        [void]$script:remoteUi.Name.Focus()
    })
    $directory.Add_TextChanged({
        Invalidate-RemoteSuggestions
        Schedule-RemoteSuggestions
        Update-RemoteAvailability
    })
    $hostName.Add_TextChanged({ Reset-RemoteBrowseSession })
    $username.Add_TextChanged({ Reset-RemoteBrowseSession })
    $password.Add_TextChanged({ Reset-RemoteBrowseSession })
    $passwordCue.Add_Click({ [void]$script:remoteUi.Password.Focus() })
    $password.Add_GotFocus({ Update-RemoteAvailability })
    $password.Add_LostFocus({ Update-RemoteAvailability })
    $port.Add_ValueChanged({ Reset-RemoteBrowseSession })
    $suggestionTimer.Add_Tick({
        $script:remoteUi.SuggestionTimer.Stop()
        Start-RemoteSuggestion
    })
    $browse.Add_Click({
        [void]$script:remoteUi.Directory.Focus()
        Start-RemoteSuggestion $true
    })
    $directory.Add_PreviewKeyDown({
        param($control, $keyEvent)
        if ($keyEvent.KeyCode -eq 'Enter' -or ($script:remoteUi.Suggestions.Items.Count -and
            $keyEvent.KeyCode -in @('Up', 'Down', 'Escape'))) { $keyEvent.IsInputKey = $true }
    })
    $directory.Add_KeyDown({
        param($control, $keyEvent)
        $choices = $script:remoteUi.Suggestions
        switch ([string]$keyEvent.KeyCode) {
            'Down' {
                if (-not $choices.Items.Count) { return }
                Move-RemoteSuggestionSelection 1
            }
            'Up' {
                if (-not $choices.Items.Count) { return }
                Move-RemoteSuggestionSelection -1
            }
            'Enter' {
                if ($choices.SelectedIndex -ge 0) { Select-RemoteSuggestion }
                else { Update-RemoteDirectoryDraft 'add' }
            }
            'Escape' {
                if (-not $choices.Items.Count) { return }
                Invalidate-RemoteSuggestions
            }
            default { return }
        }
        $keyEvent.SuppressKeyPress = $true
    })
    $suggestions.Add_MouseUp({
        param($control, $mouseEvent)
        if ($mouseEvent.Button -ne 'Left') { return }
        $index = $control.IndexFromPoint($mouseEvent.Location)
        if ($index -ge 0) {
            $control.SelectedIndex = $index
            Select-RemoteSuggestion
        }
    })
    $suggestions.Add_PreviewKeyDown({
        param($control, $keyEvent)
        if ($keyEvent.KeyCode -in @('Enter', 'Escape')) { $keyEvent.IsInputKey = $true }
    })
    $suggestions.Add_KeyDown({
        param($control, $keyEvent)
        if ($keyEvent.KeyCode -eq 'Enter') { Select-RemoteSuggestion }
        elseif ($keyEvent.KeyCode -eq 'Escape') {
            Invalidate-RemoteSuggestions
            [void]$script:remoteUi.Directory.Focus()
        } else { return }
        $keyEvent.SuppressKeyPress = $true
    })
    $pathList.Add_SelectedIndexChanged({
        $ui = $script:remoteUi
        if ($ui.DirectoryList.SelectedIndex -ge 0) {
            $ui.Directory.Text = [string]$ui.DirectoryList.SelectedItem
        }
        Update-RemoteAvailability
    })
    $addDirectory.Add_Click({ Update-RemoteDirectoryDraft 'add' })
    $renameDirectory.Add_Click({ Update-RemoteDirectoryDraft 'rename' })
    $removeDirectory.Add_Click({ Update-RemoteDirectoryDraft 'remove' })
    $saveDirectories.Add_Click({ Save-RemoteDirectoryDraft })
    $directoryWritable.Add_Click({
        $ui = $script:remoteUi
        $path = [string]$ui.DirectoryList.SelectedItem
        if (-not $path) { return }
        if ($ui.DirectoryWritable.Checked) { [void]$ui.WritableDirectories.Add($path) }
        else { [void]$ui.WritableDirectories.Remove($path) }
        Set-RemoteMessage '编辑权限已修改。已有节点可点「保存目录」，新节点可点「部署并连接」。'
        Update-RemoteAvailability
    })

    $refresh.Add_Click({ Send-RemoteRequest 'list' })
    $deploy.Add_Click({ Start-RemoteDeployment })
    $disconnect.Add_Click({ Send-RemoteRequest 'disconnect' $null (Get-SelectedRemoteNode).id })
    $remove.Add_Click({ Send-RemoteRequest 'remove' $null (Get-SelectedRemoteNode).id })
    $dialog.Add_Shown({ Send-RemoteRequest 'list' })
    Update-RemoteAvailability
    try {
        [void]$dialog.ShowDialog($form)
    } finally {
        Clear-RemoteRequest
        $suggestionTimer.Stop()
        $password.Clear()
        $suggestionTimer.Dispose()
        $script:remoteUi = $null
        $dialog.Dispose()
    }
}
