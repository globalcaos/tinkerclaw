using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public sealed class Reply {
    public bool ready;
    public string url;
    public int port;
    public int pid;

    public static Uri Parse(string line) {
        if (String.IsNullOrEmpty(line) || line.Length > 8192) return null;
        try {
            var r = new JavaScriptSerializer().Deserialize<Reply>(line);
            Uri uri;
            if (r != null && r.ready && r.pid > 0 && r.port > 0 &&
                Uri.TryCreate(r.url, UriKind.Absolute, out uri) &&
                uri.Scheme == "http" && uri.Host == "127.0.0.1" &&
                uri.UserInfo == "" && uri.Port == r.port && uri.AbsolutePath == "/launch" &&
                uri.Query == "" && System.Text.RegularExpressions.Regex.IsMatch(uri.Fragment, "^#[a-zA-Z0-9_-]{43}$")) return uri;
        } catch (Exception) { /* Non-protocol output is never displayed. */ }
        return null;
    }
}

sealed class Launcher : Form {
    readonly Label state = new Label { AutoSize = true, MaximumSize = new Size(420, 0) };
    readonly Button open = new Button { Text = "Open Tinker", AutoSize = true };
    readonly Button login = new Button { Text = "Sign in to ChatGPT", AutoSize = true, Padding = new Padding(12, 6, 12, 6),
        BackColor = Color.FromArgb(103, 63, 39), ForeColor = Color.White, FlatStyle = FlatStyle.Flat };
    readonly Button quit = new Button { Text = "Stop and quit", AutoSize = true };
    readonly NotifyIcon tray = new NotifyIcon { Text = "TinkerClaw", Icon = SystemIcons.Application };
    readonly EventWaitHandle show;
    readonly System.Windows.Forms.Timer tick = new System.Windows.Forms.Timer { Interval = 250 };
    Process supervisor, command;
    string action;
    DateTime deadline;
    bool quitting, signedIn;

    [STAThread]
    static void Main() {
        Application.EnableVisualStyles();
        bool first;
        using (var gate = new Mutex(false, @"Local\TinkerClaw.Desktop", out first))
        using (var signal = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\TinkerClaw.Show")) {
            if (!first) { signal.Set(); return; }
            Application.Run(new Launcher(signal));
        }
    }

    Launcher(EventWaitHandle signal) {
        show = signal;
        Text = "TinkerClaw";
        StartPosition = FormStartPosition.CenterScreen;
        Font = new Font("Segoe UI", 11);
        BackColor = Color.FloralWhite;
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        MaximizeBox = false;
        var panel = new FlowLayoutPanel { AutoSize = true, FlowDirection = FlowDirection.TopDown,
            WrapContents = false, Padding = new Padding(22) };
        panel.Controls.Add(new Label { Text = Text, AutoSize = true, ForeColor = Color.SaddleBrown,
            Font = new Font(Font.FontFamily, 20, FontStyle.Bold) });
        panel.Controls.Add(state);
        panel.Controls.Add(login);
        panel.Controls.Add(open);
        panel.Controls.Add(quit);
        panel.Controls.Add(new Label { AutoSize = true, Text = "Closing this window keeps TinkerClaw in the tray." });
        Controls.Add(panel);
        tray.ContextMenu = new ContextMenu();
        tray.ContextMenu.MenuItems.Add("Show TinkerClaw", (s, e) => { Reveal(); });
        tray.ContextMenu.MenuItems.Add("Stop and quit", (s, e) => { Reveal(); if (quit.Enabled) Run("stop"); });
        tray.DoubleClick += delegate { Reveal(); };
        tray.Visible = true;
        FormClosing += (s, e) => {
            if (!quitting && e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Hide(); }
        };
        FormClosed += delegate { tick.Stop(); tray.Dispose(); };
        open.Click += delegate { Run("status"); };
        login.Click += delegate { Run("login"); };
        quit.Click += delegate { Run("stop"); };
        tick.Tick += Poll;
        tick.Start();
        Shown += delegate { Run("account"); };
    }

    void Reveal() { Show(); WindowState = FormWindowState.Normal; Activate(); }

    void Idle(string message) {
        action = null;
        state.Text = message;
        open.Enabled = login.Enabled = quit.Enabled = true;
    }

    void Run(string verb) {
        action = verb;
        open.Enabled = login.Enabled = quit.Enabled = false;
        state.Text = verb == "account" ? "Checking this Windows profile..." :
            verb == "login" ? "Finish signing in through your browser. Close the sign-in window to cancel." :
            verb == "stop" ? "Stopping TinkerClaw..." : "Opening Tinker in your browser...";
        string root = Application.StartupPath;
        string operation = verb == "reconnect" ? "stop" : verb;
        var info = new ProcessStartInfo(Path.Combine(root, "node.exe"), "runtime/start.mjs " + operation) {
            WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = verb != "login",
            RedirectStandardOutput = verb != "login", RedirectStandardError = verb != "login"
        };
        info.EnvironmentVariables.Remove("NODE_OPTIONS");
        info.EnvironmentVariables.Remove("NODE_PATH");
        var p = new Process { StartInfo = info };
        deadline = DateTime.UtcNow.AddSeconds(verb == "start" ? 405 : 60);
        try {
            p.Start();
            command = p;
            if (verb == "start") supervisor = p;
            if (verb != "login") {
                p.OutputDataReceived += (s, e) => {
                    var uri = Reply.Parse(e.Data);
                    if (uri != null && !IsDisposed)
                        BeginInvoke(new Action(delegate { Ready(p, uri); }));
                };
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
            }
        } catch (Exception) {
            command = null;
            Idle("Cannot run TinkerClaw. Try the previous version or reinstall.");
        }
    }

    void Ready(Process p, Uri uri) {
        if (p != command || (action != "status" && action != "start")) return;
        command = null;
        Idle(signedIn ? "Tinker is running on this PC." :
            "Tinker is running on this PC. Sign in to ChatGPT to send messages.");
        try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
        catch (Exception) { state.Text = "Set a default browser, then choose Open Tinker."; }
    }

    void Poll(object sender, EventArgs args) {
        if (show.WaitOne(0)) Reveal();
        if (supervisor != null && supervisor.HasExited && supervisor != command) {
            supervisor.Dispose(); supervisor = null;
            if (action == null) Idle("Tinker stopped. Choose Open Tinker to restart.");
        }
        var p = command;
        if (p == null) return;
        if (!p.HasExited) {
            if (action == "start" && !quit.Enabled && DateTime.UtcNow > deadline.AddSeconds(-380)) {
                state.Text = "Tinker is still loading on this PC. Your browser will open when it is ready.";
                quit.Enabled = File.Exists(Path.Combine(Environment.GetEnvironmentVariable("LOCALAPPDATA"),
                    "TinkerClaw", "profile", "current"));
            }
            if (action != "login" && DateTime.UtcNow > deadline) {
                command = null;
                Idle("Still waiting. Stop and quit, then open TinkerClaw again.");
            }
            return;
        }
        p.WaitForExit(); // Drain asynchronous output before processing exit.
        command = null;
        string verb = action;
        int code = p.ExitCode;
        if (p == supervisor) supervisor = null;
        // Output callbacks queued by WaitForExit must run before the fallback.
        command = p;
        BeginInvoke(new Action(delegate {
            if (command == p) {
                command = null;
                if (verb == "account" && code == 0) { signedIn = true; Run("status"); }
                else if (verb == "account" && code == 2) Idle("Sign in with your own ChatGPT account to start chatting. You can also open Tinker to look around first.");
                else if (verb == "account") Idle("Cannot read the TinkerClaw profile. Try opening Tinker again.");
                else if (verb == "status" && code == 0 && supervisor == null) Run("start");
                else if (verb == "status") Idle("Tinker is busy. Wait a moment, then choose Open Tinker.");
                else if (verb == "login" && code == 0) {
                    // A previous launcher may have left the local gateway running.
                    // Stopping an idle profile is a no-op.
                    bool restart = !signedIn;
                    signedIn = true;
                    if (restart) Run("reconnect"); else Run("status");
                }
                else if (verb == "reconnect" && code == 0) Run("start");
                else if (verb == "login") Idle("Sign-in did not finish. Choose Sign in to ChatGPT to retry.");
                else if (verb == "stop" && code == 0) { quitting = true; Close(); }
                else if (verb == "stop") Idle("Could not confirm shutdown. Try Stop and quit again.");
                else Idle("Tinker did not start. Try Open Tinker or use the previous version.");
            }
            p.Dispose();
        }));
    }
}
