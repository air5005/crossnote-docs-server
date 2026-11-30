using System;
using System.Drawing;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Crossnote
{
    // This control displays only the private terminal service opened by the manager.
    public sealed class SshTerminalView : UserControl
    {
        private readonly WebView2 browser;
        private readonly Label status;

        public SshTerminalView(string profileDirectory)
        {
            Dock = DockStyle.Fill;
            BackColor = Color.FromArgb(18, 32, 31);
            browser = new WebView2 {
                Dock = DockStyle.Fill,
                AllowExternalDrop = false,
                DefaultBackgroundColor = BackColor,
                CreationProperties = new CoreWebView2CreationProperties {
                    UserDataFolder = profileDirectory,
                    IsInPrivateModeEnabled = true
                }
            };
            status = new Label {
                Dock = DockStyle.Fill,
                ForeColor = Color.WhiteSmoke,
                TextAlign = ContentAlignment.MiddleCenter,
                Text = "正在打开终端…"
            };
            Controls.Add(browser);
            Controls.Add(status);
            status.BringToFront();
        }

        public async Task OpenAsync(Uri sessionUri)
        {
            try {
                await browser.EnsureCoreWebView2Async(null);
                if (IsDisposed) return;
                var core = browser.CoreWebView2;
                var settings = core.Settings;
                settings.AreDevToolsEnabled = false;
                settings.AreDefaultContextMenusEnabled = false;
                settings.AreBrowserAcceleratorKeysEnabled = false;
                settings.AreDefaultScriptDialogsEnabled = false;
                settings.AreHostObjectsAllowed = false;
                settings.IsWebMessageEnabled = false;
                settings.IsStatusBarEnabled = false;
                settings.IsGeneralAutofillEnabled = false;
                settings.IsPasswordAutosaveEnabled = false;

                var endpoint = sessionUri.GetLeftPart(UriPartial.Path);
                core.NavigationStarting += (sender, e) => {
                    Uri target;
                    e.Cancel = !Uri.TryCreate(e.Uri, UriKind.Absolute, out target)
                        || target.GetLeftPart(UriPartial.Path) != endpoint || target.Query.Length != 0;
                };
                core.FrameNavigationStarting += (sender, e) => e.Cancel = true;
                core.NewWindowRequested += (sender, e) => e.Handled = true;
                core.LaunchingExternalUriScheme += (sender, e) => e.Cancel = true;
                core.DownloadStarting += (sender, e) => e.Cancel = true;
                core.PermissionRequested += (sender, e) => {
                    Uri target;
                    bool paste = e.PermissionKind == CoreWebView2PermissionKind.ClipboardRead
                        && e.IsUserInitiated && Uri.TryCreate(e.Uri, UriKind.Absolute, out target)
                        && target.GetLeftPart(UriPartial.Path) == endpoint;
                    e.State = paste ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
                    e.SavesInProfile = false;
                };
                bool loading = true;
                core.NavigationCompleted += (sender, e) => {
                    if (IsDisposed || !loading) return;
                    loading = false;
                    if (e.IsSuccess) {
                        status.Visible = false;
                        if (Visible) browser.Focus();
                    } else {
                        ShowMessage("无法连接本机终端服务。请关闭此终端，重新打开。");
                    }
                };
                core.ProcessFailed += (sender, e) => {
                    if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited ||
                        e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) {
                        ShowMessage("终端页面已停止。请关闭此终端，重新打开。");
                    }
                };
                core.Navigate(sessionUri.AbsoluteUri);
            } catch (Exception) {
                ShowMessage("终端无法启动。请安装或更新 Microsoft Edge WebView2 Evergreen 运行时，然后重新打开终端。");
            }
        }

        private void ShowMessage(string message)
        {
            if (IsDisposed || Disposing) return;
            status.Text = message;
            status.Visible = true;
            status.BringToFront();
        }
    }
}
