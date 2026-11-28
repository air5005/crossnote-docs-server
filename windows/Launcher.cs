using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

internal static class Launcher
{
    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            string project = AppDomain.CurrentDomain.BaseDirectory;
            string manager = Path.Combine(project, "windows", "manager.ps1");
            if (!File.Exists(manager))
            {
                throw new FileNotFoundException("找不到管理界面脚本，请完整解压便携包。", manager);
            }

            string powershell = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.System),
                "WindowsPowerShell", "v1.0", "powershell.exe");
            var startInfo = new ProcessStartInfo(powershell)
            {
                Arguments = "-NoProfile -STA -WindowStyle Hidden -Command \"& ([scriptblock]::Create((Get-Content -LiteralPath $env:CROSSNOTE_MANAGER_SCRIPT -Raw -Encoding UTF8)))\"",
                WorkingDirectory = project,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden
            };

            startInfo.EnvironmentVariables["CROSSNOTE_MANAGER_SCRIPT"] = manager;
            bool startService = args.Length > 0 && args[0] == "--start";
            int configArgument = startService ? 1 : 0;
            startInfo.EnvironmentVariables["CROSSNOTE_MANAGER_CONFIG"] =
                args.Length > configArgument && !string.IsNullOrWhiteSpace(args[configArgument])
                    ? Path.GetFullPath(args[configArgument]) : "";
            startInfo.EnvironmentVariables["CROSSNOTE_MANAGER_START"] = startService ? "1" : "";

            using (Process process = Process.Start(startInfo))
            {
                if (process == null)
                {
                    throw new InvalidOperationException("无法启动管理界面。");
                }
            }

            return 0;
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "Crossnote 文档服务", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
