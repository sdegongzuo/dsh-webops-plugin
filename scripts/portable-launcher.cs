using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using Microsoft.Win32;

internal static partial class PortableLauncher
{
    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            var root = AppDomain.CurrentDomain.BaseDirectory;
            var app = Path.Combine(root, "app");
            var exe = Path.Combine(app, DesktopExecutable);
            if (!File.Exists(exe)) throw new FileNotFoundException("找不到桌面程序，请将整个便携包解压到同一目录。", exe);

            var start = new ProcessStartInfo(exe, string.Join(" ", args.Select(QuoteArgument)))
            {
                UseShellExecute = false,
                WorkingDirectory = app,
            };
            // .NET Framework 会在首次读取 EnvironmentVariables 时添加继承项，遇到大小写重复键会抛异常。
            // 先在启动器进程内移除重复项，再把 Windows 原本查到的值交给子进程。
            var duplicates = Environment.GetEnvironmentVariables().Keys.Cast<string>()
                .GroupBy(name => name, StringComparer.OrdinalIgnoreCase)
                .Where(group => group.Skip(1).Any())
                .ToArray();
            var inheritedValues = duplicates.ToDictionary(group => group.Key,
                group => Environment.GetEnvironmentVariable(group.Key) ?? "");
            foreach (var name in duplicates.SelectMany(group => group))
                Environment.SetEnvironmentVariable(name, null);
            var env = start.EnvironmentVariables;
            foreach (var entry in inheritedValues) env[entry.Key] = entry.Value;
            env.Remove("ELECTRON_RUN_AS_NODE");
            env.Remove("NODE_OPTIONS");
            env["PATH"] = Environment.SystemDirectory + ";" + env["PATH"];
            env["DSH_HOME"] = Directory.CreateDirectory(Path.Combine(root, "home")).FullName;

            var proxyFile = Path.Combine(root, "proxy.txt");
            var proxy = File.Exists(proxyFile) ? File.ReadLines(proxyFile).FirstOrDefault() : null;
            proxy = string.IsNullOrWhiteSpace(proxy) ? ReadSystemProxy() : proxy.Trim();
            if (proxy != null) env["HTTPS_PROXY"] = env["HTTP_PROXY"] = proxy;
            env["NO_PROXY"] = DirectHosts;
            env["GROK_BUILD_CLIENT_VERSION"] = "1.0.13";

            using (Process.Start(start)) { }
            return 0;
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "DeepSeek Harness 无法启动", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static string ReadSystemProxy()
    {
        using (var settings = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Internet Settings"))
        {
            if (settings == null || !Equals(settings.GetValue("ProxyEnable"), 1)) return null;
            var server = settings.GetValue("ProxyServer") as string;
            if (server == null || !Regex.IsMatch(server.Trim(), @"^(?:[^\s=:;/]+|\[[0-9a-fA-F:]+\]):\d+$")) return null;
            return "http://" + server.Trim();
        }
    }

    // Windows 参数中，双引号前和结束引号前的反斜杠需要转义。
    private static string QuoteArgument(string value)
    {
        return "\"" + Regex.Replace(value, @"(\\*)(""|\z)", match =>
            new string('\\', match.Groups[1].Length * 2) + (match.Groups[2].Length == 1 ? "\\\"" : "")) + "\"";
    }
}
