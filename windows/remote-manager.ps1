$script:remoteUi = $null
$script:remotePending = $null

function Test-RemoteManagerReady {
    return [bool]($script:serviceProcess -and $script:serviceUrl -and -not $script:exitRequested)
}

function Get-SelectedRemoteNode {
    if ($script:remoteUi.List.SelectedItems.Count) {
        return $script:remoteUi.List.SelectedItems[0].Tag
    }
}

function Set-RemoteMessage([string]$message, [bool]$errorState = $false) {
    if ($script:remoteUi) {
        $script:remoteUi.Status.Text = $message
        $script:remoteUi.Status.ForeColor = if ($errorState) { $colors.Danger } else { $colors.Muted }
    }
}

function Update-RemoteAvailability {
    $ready = Test-RemoteManagerReady
    $remoteNodes.Enabled = $ready
    if (-not $script:remoteUi) { return }

    $ui = $script:remoteUi
    $node = Get-SelectedRemoteNode
    $available = $ready -and (-not $script:remotePending)
    $ui.List.Enabled = $available
    $ui.New.Enabled = $available
    $ui.Refresh.Enabled = $available
    $ui.Password.Enabled = $available
    $ui.Deploy.Enabled = $available
    $ui.Deploy.Text = if ($node) { '重新连接' } else { '部署并连接' }
    $ui.Disconnect.Enabled = $available -and [bool]$node.online
    $ui.Remove.Enabled = $available -and [bool]$node
    foreach ($field in @($ui.Name, $ui.Host, $ui.Port, $ui.Username, $ui.Directory)) {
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
        $script:remoteUi.Password.Clear()
        Set-RemoteMessage '本地文档服务已停止。请启动服务后重新打开节点管理。' $true
    }
    Update-RemoteAvailability
}

function Check-RemoteRequestTimeout {
    if ($script:remotePending -and [DateTime]::UtcNow -ge $script:remotePending.Deadline) {
        Clear-RemoteRequest
        Set-RemoteMessage '等待操作结果超时。请刷新列表查看节点状态。' $true
        Update-RemoteAvailability
    }
}

function Send-RemoteRequest([string]$action, [hashtable]$source, [string]$id) {
    if ($script:remotePending -or (-not (Test-RemoteManagerReady))) {
        if ($source) { $source.Remove('password') }
        return
    }
    $requestId = [Guid]::NewGuid().ToString('N')
    $data = @{ action = $action; requestId = $requestId }
    if ($source) { $data.source = $source }
    if ($id) { $data.id = $id }
    $script:remotePending = @{
        Id = $requestId
        Action = $action
        Source = $source
        Target = $id
        Deadline = [DateTime]::UtcNow.AddMinutes(5)
    }
    Set-RemoteMessage '正在处理，请稍候…'
    Update-RemoteAvailability
    $bytes = $null
    try {
        $bytes = $utf8.GetBytes(($data | ConvertTo-Json -Compress -Depth 4) + "`n")
        $stream = $script:serviceProcess.StandardInput.BaseStream
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush()
    } catch {
        Clear-RemoteRequest
        Set-RemoteMessage '无法向本地文档服务发送请求。' $true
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
    $ui.Directory.Text = [string]$node.directory
    $ui.Password.Clear()
    Update-RemoteAvailability
}

function Set-RemoteRows($nodes, [string]$selectedId) {
    $ui = $script:remoteUi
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
            [void]$item.SubItems.Add([string]$node.directory)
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
    Fill-RemoteFields (Get-SelectedRemoteNode)
}

function Confirm-RemoteHostFingerprint([string]$address, [string]$fingerprint) {
    $prompt = "请通过服务器管理员或其他可信渠道核对 $address 的 SSH 指纹。`n`n$fingerprint`n`n仅在指纹完全一致时选择「是」。"
    $answer = [Windows.Forms.MessageBox]::Show(
        $script:remoteUi.Dialog, $prompt, '确认远程服务器身份', 'YesNo', 'Warning', 'Button2')
    return ($answer -eq 'Yes')
}

function Receive-RemoteResult($response) {
    $pending = $script:remotePending
    if (-not $script:remoteUi -or -not $pending -or $response.requestId -ne $pending.Id) { return }

    if (-not $response.ok -and $response.code -eq 'HOST_KEY_REQUIRED' -and
        $pending.Source -and -not $pending.Source.fingerprint -and
        [string]$response.fingerprint -cmatch '\ASHA256:[A-Za-z0-9+/]{43}\z') {
        $confirmed = Confirm-RemoteHostFingerprint $pending.Source.host $response.fingerprint
        if ($script:remotePending -ne $pending) { return }
        if ($confirmed) {
            $pending.Source.fingerprint = [string]$response.fingerprint
            $script:remotePending = $null
            Send-RemoteRequest 'deploy' $pending.Source
            return
        }
        Clear-RemoteRequest
        Set-RemoteMessage '已取消远程连接。'
        Update-RemoteAvailability
        return
    }

    $selected = (Get-SelectedRemoteNode).id
    if ($response.ok -and $pending.Source) {
        foreach ($node in @($response.result)) {
            if (($pending.Source.id -and $node.id -eq $pending.Source.id) -or
                ($node.host -eq $pending.Source.host -and $node.port -eq $pending.Source.port -and
                 $node.username -eq $pending.Source.username -and $node.directory -ceq $pending.Source.directory)) {
                $selected = $node.id
                break
            }
        }
    }

    $message = [string]$response.error
    if ($pending.Source -and $pending.Source.password) {
        $message = $message.Replace($pending.Source.password, '••••')
    }
    Clear-RemoteRequest
    if ($response.ok) {
        Set-RemoteRows $response.result $selected
        $message = switch ($pending.Action) {
            'deploy' { '远程节点已连接。' }
            'disconnect' { '已断开远程节点。' }
            'remove' { '已移除远程节点。' }
            default { if ($script:remoteUi.List.Items.Count) { '节点列表已更新。' } else { '暂无远程节点。请填写连接信息。' } }
        }
        Set-RemoteMessage $message
    } else {
        if (-not $message) { $message = '远程节点操作失败。' }
        Set-RemoteMessage $message $true
    }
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
    $directory = $ui.Directory.Text
    $address = Get-RemoteIPAddress $ui.Host.Text
    if (-not $ui.Name.Text.Trim() -or -not $address -or -not $ui.Username.Text.Trim() -or
        -not $directory.StartsWith('/') -or -not $ui.Password.Text) {
        Set-RemoteMessage '请填写名称、SSH IP 地址（IPv4 或 IPv6）、用户名、密码和以 / 开头的远程文档目录。' $true
        return
    }
    $source = @{
        name = $ui.Name.Text.Trim()
        host = $address
        port = [int]$ui.Port.Value
        username = $ui.Username.Text.Trim()
        password = $ui.Password.Text
        directory = $directory
    }
    if ($node) {
        $source.id = $node.id
        if ($node.fingerprint) { $source.fingerprint = $node.fingerprint }
    }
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
    $dialog.ClientSize = [Drawing.Size]::new(716, 440)
    $dialog.MinimumSize = [Drawing.Size]::new(650, 425)

    $layout = New-Row @(0)
    $layout.Padding = [Windows.Forms.Padding]::new(16, 12, 16, 12)
    $layout.RowCount = 5
    foreach ($height in @(42, 0, 135, 44, 45)) {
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
    $fields.RowCount = 4
    foreach ($index in (1..4)) {
        [void]$fields.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 25))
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
    $directory = [Windows.Forms.TextBox]::new()
    $directory.MaxLength = 4096
    Add-RemoteField $fields '节点名称' $name 0 0
    Add-RemoteField $fields 'SSH IP 地址' $hostName 2 0
    Add-RemoteField $fields 'SSH 端口' $port 0 1
    Add-RemoteField $fields 'SSH 用户名' $username 2 1
    Add-RemoteField $fields 'SSH 密码' $password 0 2
    Add-RemoteField $fields '远程文档目录' $directory 0 3
    $fields.SetColumnSpan($directory, 3)
    $layout.Controls.Add($fields, 0, 2)

    $deploy = New-Button '部署并连接' 'Primary'
    $disconnect = New-Button '断开连接'
    $remove = New-Button '移除节点' 'Danger'
    $close = New-Button '关闭'
    $close.DialogResult = 'Cancel'
    $dialog.CancelButton = $close
    $actions = New-Toolbar
    $actions.Padding = [Windows.Forms.Padding]::new(0, 4, 0, 0)
    $actions.Controls.AddRange(@($deploy, $disconnect, $remove, $close))
    $layout.Controls.Add($actions, 0, 3)

    $status = New-Label ''
    $status.AutoEllipsis = $true
    $layout.Controls.Add($status, 0, 4)
    $script:remoteUi = @{
        Dialog = $dialog; List = $list; Status = $status; Updating = $false
        Name = $name; Host = $hostName; Port = $port; Username = $username
        Password = $password; Directory = $directory; New = $new; Refresh = $refresh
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
        $password.Clear()
        $script:remoteUi = $null
        $dialog.Dispose()
    }
}
