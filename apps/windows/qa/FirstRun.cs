// QA only. Run beside the packaged launcher in a disposable copy.
// The picture is drawn by the app's own form, never from the user's screen.
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

static class FirstRun {
    static readonly Timer poll = new Timer { Interval = 200 };
    static int ticks;
    static bool captured;

    [STAThread]
    static int Main() {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string profile = Path.Combine(root, "Fresh User " + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(profile);
        foreach (string key in new [] { "LOCALAPPDATA", "APPDATA", "USERPROFILE", "HOME", "TEMP", "TMP" })
            Environment.SetEnvironmentVariable(key, profile);
        poll.Tick += delegate {
            if (++ticks > 200) { Console.WriteLine("Launcher timeout"); Environment.Exit(2); }
            if (captured || Application.OpenForms.Count != 1) return;
            Form form = Application.OpenForms[0];
            if (form.Text != "TinkerClaw" || !form.Visible) return;
            Button stop = null;
            bool connect = false, open = false, first = false;
            foreach (Control panel in form.Controls)
                foreach (Control c in panel.Controls) {
                    if (!c.Visible || !c.Enabled) continue;
                    if (c is Button && c.Text == "Sign in to ChatGPT") connect = true;
                    if (c is Button && c.Text == "Open Tinker") open = true;
                    if (c is Button && c.Text == "Stop and quit") stop = (Button)c;
                    if (c is Label && c.Text.StartsWith("Sign in with your own ChatGPT account")) first = true;
                }
            if (!first || !connect || !open || stop == null) return;
            using (var picture = new Bitmap(form.Width, form.Height)) {
                form.DrawToBitmap(picture, new Rectangle(Point.Empty, form.Size));
                picture.Save(Path.Combine(root, "first-run.png"), ImageFormat.Png);
            }
            captured = true;
            stop.PerformClick();
        };
        poll.Start();
        Assembly.LoadFrom(Path.Combine(root, "TinkerClaw.exe")).EntryPoint.Invoke(null, null);
        poll.Dispose();
        return captured ? 0 : 1;
    }
}
