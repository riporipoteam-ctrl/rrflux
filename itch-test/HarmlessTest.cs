using System;
using System.IO;
using System.Windows.Forms;
using System.Drawing;

public class HarmlessTest : Form
{
    public HarmlessTest()
    {
        Text = "Harmless unsigned test - LAUNCHED OK";
        Width = 900; Height = 420;
        BackColor = Color.FromArgb(20, 120, 60);
        var label = new Label();
        label.Text = "LAUNCHED OK\nUnsigned harmless test exe\nNo SmartScreen dialog blocked this launch";
        label.Font = new Font("Segoe UI", 28, FontStyle.Bold);
        label.ForeColor = Color.White;
        label.Dock = DockStyle.Fill;
        label.TextAlign = ContentAlignment.MiddleCenter;
        Controls.Add(label);
        try {
            string dir = AppDomain.CurrentDomain.BaseDirectory;
            File.WriteAllText(Path.Combine(dir, "launched.txt"),
                "launched " + DateTime.UtcNow.ToString("o") + Environment.NewLine);
        } catch {}
    }
    [STAThread]
    public static void Main() { Application.EnableVisualStyles(); Application.Run(new HarmlessTest()); }
}
