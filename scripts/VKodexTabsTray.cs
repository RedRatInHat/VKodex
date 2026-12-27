using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading;
using System.Windows.Forms;
using Timer = System.Windows.Forms.Timer;

namespace VKodex.DesktopTabs
{
    internal sealed class Tray : IDisposable
    {
        private readonly Thread thread;
        private readonly Store store;
        private readonly Desktop desktop;
        private volatile bool stopping;
        private string revision;
        private DateTime nextRead, nextStatus, stable;
        private Picker picker;

        internal static Tray Start(string data)
        {
            try { return Environment.UserInteractive ? new Tray(data) : null; }
            catch { Console.Error.WriteLine("VKodex tab tray unavailable."); return null; }
        }
        private Tray(string data)
        {
            store = new Store(data);
            desktop = new Desktop(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".codex"));
            thread = new Thread(Run) { IsBackground = true, Name = "VKodex Desktop tabs" };
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
        }
        public void Dispose()
        {
            stopping = true;
            thread.Join(1600);
        }

        private void Run()
        {
            try
            {
                bool first;
                using (var instance = new Mutex(false, @"Local\VKodex-DesktopTabs-v1", out first))
                {
                    if (!first) return;
                    Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException, true);
                    Application.ThreadException += (sender, e) => Console.Error.WriteLine("VKodex tab UI unavailable.");
                    Application.EnableVisualStyles();
                    using (var icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath))
                    using (var menu = new ContextMenuStrip())
                    using (var tray = new NotifyIcon { Icon = icon, ContextMenuStrip = menu, Text = "VKodex", Visible = true })
                    using (var timer = new Timer { Interval = 1000 })
                    {
                        menu.Items.Add("Вкладки ChatGPT…", null, (s, e) => ShowPicker());
                        tray.DoubleClick += (s, e) => ShowPicker();
                        tray.BalloonTipClicked += (s, e) => ShowPicker();
                        timer.Tick += (s, e) => {
                            if (stopping) { Application.ExitThread(); return; }
                            Poll(tray);
                        };
                        timer.Start();
                        Poll(tray);
                        Application.Run();
                    }
                }
            }
            catch { Console.Error.WriteLine("VKodex tab tray stopped. Bridge remains active."); }
        }

        private void ShowPicker()
        {
            if (stopping) return;
            if (picker != null && !picker.IsDisposed) { picker.Activate(); return; }
            try
            {
                // A fresh install does not collect browser history silently.
                if (!store.Enabled)
                {
                    if (MessageBox.Show("Сохранять адреса вкладок ChatGPT на этом ПК для восстановления после смены аккаунта?\n\n" +
                        "Копии шифруются для текущего пользователя Windows. Адреса не отправляются в VK.",
                        "VKodex · Вкладки ChatGPT", MessageBoxButtons.YesNo, MessageBoxIcon.Question,
                        MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
                    store.Enable();
                }
                picker = new Picker(store, desktop);
                picker.Show();
            }
            catch { MessageBox.Show("Не удалось открыть локальное хранилище вкладок.", "VKodex"); }
        }

        private void Poll(NotifyIcon tray)
        {
            if (!store.Enabled) return;
            var now = DateTime.UtcNow;
            try
            {
                string stamp = desktop.Revision();
                if (stamp == revision && now < nextRead) return;
                var current = desktop.Read();
                var v = store.Load();
                if (v.Observe(current))
                {
                    store.Save(v);
                    stable = now;
                    nextStatus = DateTime.MinValue;
                }
                if (stable == DateTime.MinValue) stable = now;
                if (v.notice.HasValue && v.live != null && (now - stable).TotalSeconds >= 5)
                {
                    if (v.ShouldOffer())
                        tray.ShowBalloonTip(15000, "VKodex · Вкладки ChatGPT",
                            "После входа доступны сохранённые вкладки. Нажмите, чтобы выбрать страницы.", ToolTipIcon.Info);
                    v.notice = null;
                    store.Save(v);
                }
                if (now >= nextStatus)
                {
                    store.Status(v.live == null ? "signed-out" : "watching", current.tabs.Count);
                    nextStatus = now.AddSeconds(30);
                }
                tray.Text = v.live == null ? "VKodex · Ожидаю входа в ChatGPT" : "VKodex · Вкладок ChatGPT сохранено — " + current.tabs.Count;
                revision = stamp;
                nextRead = now.AddSeconds(v.notice.HasValue && v.live != null ? 1 : 15);
            }
            catch
            {
                revision = null;
                stable = DateTime.MinValue;
                tray.Text = "VKodex · Ожидаю данные вкладок ChatGPT";
                if (now >= nextStatus)
                {
                    try { store.Status("retry", 0); } catch { }
                    nextStatus = now.AddSeconds(10);
                }
            }
        }
    }

    internal sealed class Picker : Form
    {
        private sealed class Choice
        {
            internal Snapshot Copy;
            internal string Kind;
            public override string ToString()
            {
                return Desktop.Epoch.AddSeconds(Copy.at).ToLocalTime().ToString("dd.MM.yyyy HH:mm:ss") +
                    "     ·     " + Kind + "     ·     вкладок " + Copy.tabs.Count;
            }
        }

        private readonly Store store;
        private readonly Desktop desktop;
        private readonly ComboBox history = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Dock = DockStyle.Fill };
        private readonly Label note = new Label { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft };
        private readonly Label status = new Label { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft };
        private readonly ListView list = new ListView { View = View.Details, CheckBoxes = true, FullRowSelect = true,
            HideSelection = false, Dock = DockStyle.Fill, HeaderStyle = ColumnHeaderStyle.Nonclickable };
        private readonly Button open = new Button { Text = "Восстановить выбранные", AutoSize = true };
        private readonly Button select = new Button { Text = "Выбрать доступные", AutoSize = true };
        private readonly Button refresh = new Button { Text = "Обновить", AutoSize = true };
        private readonly Queue<Tab> queue = new Queue<Tab>();
        private readonly Timer step = new Timer { Interval = 500 };
        private readonly Stopwatch elapsed = new Stopwatch();
        private string owner;
        private Restore session;
        private bool checking;
        private int done;

        internal Picker(Store store, Desktop desktop)
        {
            this.store = store;
            this.desktop = desktop;
            Text = "VKodex · Восстановление вкладок ChatGPT";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            StartPosition = FormStartPosition.CenterScreen;
            Font = new Font("Segoe UI", 10);
            MinimumSize = new Size(760, 430);
            ClientSize = new Size(960, 530);
            var layout = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 5, Padding = new Padding(15) };
            layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 45));
            layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 45));
            layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            var bar = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft };
            bar.Controls.AddRange(new Control[] { open, select, refresh });
            list.Columns.Add("Исходный чат", 280);
            list.Columns.Add("Страница", 415);
            list.Columns.Add("Состояние", 185);
            layout.Controls.Add(history);
            layout.Controls.Add(note);
            layout.Controls.Add(list);
            layout.Controls.Add(status);
            layout.Controls.Add(bar);
            Controls.Add(layout);
            history.SelectedIndexChanged += (s, e) => Fill();
            list.ItemCheck += (s, e) => { if (list.Items[e.Index].Tag == null) e.NewValue = CheckState.Unchecked; };
            list.ItemChecked += (s, e) => { open.Enabled = session == null && list.CheckedItems.Count > 0; };
            refresh.Click += (s, e) => Reload();
            select.Click += (s, e) => { foreach (ListViewItem row in list.Items) row.Checked = row.Tag != null; };
            open.Click += (s, e) => BeginRestore();
            step.Tick += (s, e) => Advance();
            FormClosed += (s, e) => step.Dispose();
            Shown += (s, e) => Reload();
        }

        private void Reload()
        {
            history.Items.Clear();
            list.Items.Clear();
            open.Enabled = select.Enabled = false;
            try
            {
                var v = store.Load();
                var copies = v.exits.Select(x => new Choice { Copy = x, Kind = "Смена аккаунта" })
                    .Concat(v.changes.Select(x => new Choice { Copy = x, Kind = "История" }))
                    .Concat(new[] { new Choice { Copy = v.recovered, Kind = "Ранняя копия" }, new Choice { Copy = v.live, Kind = "Текущие" } })
                    .Where(x => x.Copy != null && x.Copy.tabs.Count != 0).OrderByDescending(x => x.Copy.at).ToList();
                history.Items.AddRange(copies.ToArray());
                if (copies.Count == 0) { note.Text = "Пока нет сохранённых вкладок. После открытия страниц нажмите «Обновить»."; status.Text = ""; return; }
                history.SelectedIndex = Math.Max(0, copies.FindIndex(x => x.Copy == v.recovered || v.exits.Contains(x.Copy)));
            }
            catch { note.Text = "Не удалось прочитать локальные копии."; status.Text = ""; }
        }

        private void Fill()
        {
            list.Items.Clear();
            open.Enabled = select.Enabled = false;
            status.Text = "";
            var choice = history.SelectedItem as Choice;
            if (choice == null) return;
            try
            {
                var current = desktop.Read();
                owner = current.owner;
                if (owner == Desktop.SignedOut) { note.Text = "Войдите в ChatGPT Desktop и нажмите «Обновить»."; return; }
                var existing = new HashSet<string>(current.tabs.Select(t => t.Key()));
                var names = desktop.Names(choice.Copy.tabs);
                var receipts = store.Receipts(current);
                var seen = new HashSet<string>();
                note.Text = owner == choice.Copy.owner ? "Отметьте страницы, которые нужно открыть в исходных чатах." :
                    "Копия прежнего аккаунта. Перед восстановлением проверьте чаты и страницы.";
                int ready = 0;
                foreach (var t in choice.Copy.tabs.Where(t => t.Safe()))
                {
                    string key = t.Key(), title;
                    bool local = names.TryGetValue(t.chat, out title);
                    string reason = !local ? "Нет локального чата" : existing.Contains(key) ? "Уже открыта" :
                        !seen.Add(key) ? "Повтор в копии" : receipts.ContainsKey(t.Receipt(owner)) ? "Нужно сверить" : null;
                    var row = new ListViewItem(new[] { title ?? t.chat.Substring(0, 8), t.url.Split('?', '#')[0], reason ?? "Можно вернуть" });
                    if (reason == null) { row.Tag = t; ready++; }
                    else row.ForeColor = SystemColors.GrayText;
                    list.Items.Add(row);
                }
                select.Enabled = ready > 0;
                status.Text = "Доступно для восстановления — " + ready + " из " + choice.Copy.tabs.Count + ".";
            }
            catch { list.Items.Clear(); note.Text = "Не удалось проверить чаты. После запуска Desktop нажмите «Обновить»."; }
        }

        private void BeginRestore()
        {
            var targets = list.CheckedItems.Cast<ListViewItem>().Select(row => row.Tag).OfType<Tab>().ToList();
            if (targets.Count == 0 || session != null || MessageBox.Show(this,
                "Открыть выбранные страницы (" + targets.Count + ") в исходных чатах текущего аккаунта?\n\n" +
                "Desktop переключится между чатами. Данные входа не переносятся.",
                "VKodex · Вкладки ChatGPT", MessageBoxButtons.YesNo, MessageBoxIcon.Question,
                MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            list.Enabled = refresh.Enabled = select.Enabled = history.Enabled = open.Enabled = false;
            foreach (var t in targets) queue.Enqueue(t);
            done = 0;
            session = new Restore(store, owner);
            Advance();
        }

        private void Advance()
        {
            step.Stop();
            try
            {
                if (!checking && queue.Count == 0) { Finish("Готово."); return; }
                if (!checking) elapsed.Restart();
                var result = checking ? session.Verify(desktop.Read()) :
                    session.Send(queue.Dequeue(), t => desktop.Names(new[] { t }).ContainsKey(t.chat), desktop.Read,
                        link => { using (Process.Start(new ProcessStartInfo(link) { UseShellExecute = true })) { } });
                switch (result)
                {
                    case Result.Waiting:
                        if (elapsed.Elapsed.TotalSeconds >= 15) { Finish("Desktop не подтвердил открытие. Автоповтора не будет."); return; }
                        checking = true;
                        status.Text = "Ожидаю подтверждения от Desktop…";
                        break;
                    case Result.AlreadyOpen: case Result.Restored:
                        if (result == Result.Restored) done++;
                        checking = false;
                        break;
                    case Result.Redirect: Finish("Адрес изменился. Проверьте страницу в Desktop."); return;
                    case Result.Changed: Finish("Аккаунт изменился. Проверьте вкладки после входа."); return;
                    default: Finish("Проверьте последнюю вкладку и исходный чат в Desktop."); return;
                }
                step.Start();
            }
            catch { Finish("Открытие остановлено. Сверьте последнюю вкладку в Desktop."); }
        }
        private void Finish(string message)
        {
            queue.Clear();
            checking = false;
            session = null;
            list.Enabled = refresh.Enabled = history.Enabled = true;
            Fill();
            status.Text = "Подтверждено — " + done + ". " + message;
        }
    }
}
