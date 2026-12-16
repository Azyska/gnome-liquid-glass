import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

const DASH_TO_DOCK_SCHEMA = 'org.gnome.shell.extensions.dash-to-dock';

function hasSchema(schemaId) {
  try {
    return !!Gio.SettingsSchemaSource.get_default()?.lookup(schemaId, true);
  } catch (_e) {
    return false;
  }
}

function getSettings(schemaId) {
  try {
    if (!hasSchema(schemaId)) return null;
    return new Gio.Settings({ schema_id: schemaId });
  } catch (_e) {
    return null;
  }
}

function hasKey(settings, key) {
  try {
    return settings?.settings_schema?.has_key(key) ?? false;
  } catch (_e) {
    return false;
  }
}

function readValue(settings, key) {
  try {
    return settings.get_value(key).deep_unpack();
  } catch (_e) {
    return undefined;
  }
}

export function addDockPreferences(page, controls) {
  const dockGroup = controls.group(page, 'Dock',
    'Pengaturan kaca Dock Liquid Glass dan integrasi Dash to Dock.');

  controls.toggle(dockGroup, 'Aktifkan kaca Dock', 'enable-dock-glass');
  controls.number(dockGroup, 'Perluasan kaca', ['dock-glass-expand'], 0, 50, 1, '', { slider: true });
  controls.number(dockGroup, 'Jarak tepi', ['dock-margin-bottom'], -5, 60, 1, '', { slider: true });

  const wave = controls.group(page, 'Gelombang Ikon Dock',
    'Ikon membesar halus saat kursor lewat, lalu kembali normal saat kursor keluar (tanpa beban saat diam).');
  controls.toggle(wave, 'Aktifkan gelombang hover', 'dock-magnify-enabled',
    'Animasi hanya berjalan saat pointer berada di area dock.');
  controls.number(wave, 'Skala maksimal', ['dock-magnify-scale'], 1.0, 2.5, 0.05, '', { slider: true });
  controls.number(wave, 'Radius gelombang', ['dock-magnify-radius'], 40, 320, 5, 'px', { slider: true });

  addDashToDockIntegration(page, controls);
}

function addDashToDockIntegration(page, controls) {
  const dtd = getSettings(DASH_TO_DOCK_SCHEMA);
  const group = controls.group(page, 'Integrasi Dash to Dock',
    dtd
      ? 'Kontrol Dash to Dock langsung dari sini agar menyatu dengan Liquid Glass.'
      : 'Dash to Dock tidak terdeteksi. Pasang/aktifkan Dash to Dock untuk mengatur auto-hide, posisi, dan transparansi dari sini.');

  if (!dtd) {
    const row = new Adw.ActionRow({
      title: 'Status',
      subtitle: 'Schema org.gnome.shell.extensions.dash-to-dock tidak ditemukan.',
    });
    group.add(row);
    return;
  }

  // Auto-hide / intellihide
  if (hasKey(dtd, 'dock-fixed') || hasKey(dtd, 'intellihide')) {
    const row = new Adw.ComboRow({
      title: 'Perilaku sembunyi',
      subtitle: 'Atur apakah dock selalu tampil, auto-hide, atau intellihide.',
      model: Gtk.StringList.new(['Selalu tampil', 'Auto-hide', 'Intellihide']),
    });
    group.add(row);
    const refresh = () => {
      const fixed = hasKey(dtd, 'dock-fixed') ? !!readValue(dtd, 'dock-fixed') : true;
      const intellihide = hasKey(dtd, 'intellihide') ? !!readValue(dtd, 'intellihide') : true;
      row.selected = fixed ? 0 : (intellihide ? 2 : 1);
    };
    row.connect('notify::selected', () => {
      const sel = row.selected;
      if (hasKey(dtd, 'dock-fixed')) dtd.set_boolean('dock-fixed', sel === 0);
      if (hasKey(dtd, 'intellihide')) dtd.set_boolean('intellihide', sel !== 1 ? true : false);
      if (hasKey(dtd, 'manualhide')) dtd.set_boolean('manualhide', false);
    });
    const ids = [];
    for (const key of ['dock-fixed', 'intellihide', 'manualhide']) {
      if (hasKey(dtd, key)) ids.push(dtd.connect(`changed::${key}`, refresh));
    }
    refresh();
    // Disconnect on window close.
    controls.window.connect('close-request', () => { for (const id of ids) { try { dtd.disconnect(id); } catch (_e) {} } });
  }

  // Position
  if (hasKey(dtd, 'dock-position')) {
    const row = new Adw.ComboRow({
      title: 'Posisi dock',
      model: Gtk.StringList.new(['Bawah', 'Kiri', 'Kanan', 'Atas']),
    });
    group.add(row);
    const positions = ['BOTTOM', 'LEFT', 'RIGHT', 'TOP'];
    const refresh = () => {
      const value = String(readValue(dtd, 'dock-position') ?? 'BOTTOM').toUpperCase();
      const idx = positions.indexOf(value);
      row.selected = idx >= 0 ? idx : 0;
    };
    row.connect('notify::selected', () => {
      dtd.set_string('dock-position', positions[row.selected] ?? 'BOTTOM');
    });
    const id = dtd.connect('changed::dock-position', refresh);
    controls.window.connect('close-request', () => { try { dtd.disconnect(id); } catch (_e) {} });
    refresh();
  }

  // Icon size
  if (hasKey(dtd, 'dash-max-icon-size')) {
    const row = new Adw.SpinRow({
      title: 'Ukuran ikon',
      subtitle: 'Ukuran ikon Dash to Dock (px).',
      adjustment: new Gtk.Adjustment({ lower: 16, upper: 128, step_increment: 2, page_increment: 8 }),
      digits: 0,
    });
    group.add(row);
    let syncing = false;
    const refresh = () => {
      syncing = true;
      row.value = Number(readValue(dtd, 'dash-max-icon-size') ?? 48);
      syncing = false;
    };
    row.connect('notify::value', () => { if (!syncing) dtd.set_int('dash-max-icon-size', Math.round(row.value)); });
    const id = dtd.connect('changed::dash-max-icon-size', refresh);
    controls.window.connect('close-request', () => { try { dtd.disconnect(id); } catch (_e) {} });
    refresh();
  }

  // One-click transparency sync
  const syncRow = new Adw.ActionRow({
    title: 'Sinkronkan transparansi Dash to Dock',
    subtitle: 'Membuat latar Dash to Dock transparan agar kaca Liquid Glass terlihat bersih.',
  });
  const applyBtn = new Gtk.Button({ label: 'Terapkan', valign: Gtk.Align.CENTER });
  applyBtn.add_css_class('suggested-action');
  applyBtn.connect('clicked', () => {
    applyDashToDockTransparency(dtd);
  });
  syncRow.add_suffix(applyBtn);
  syncRow.activatable_widget = applyBtn;
  group.add(syncRow);

  // Optional: restore default-ish transparency (safe)
  const restoreRow = new Adw.ActionRow({
    title: 'Pulihkan transparansi bawaan Dash to Dock',
    subtitle: 'Mengembalikan mode transparansi Dash to Dock ke nilai default umum.',
  });
  const restoreBtn = new Gtk.Button({ label: 'Pulihkan', valign: Gtk.Align.CENTER });
  restoreBtn.connect('clicked', () => {
    restoreDashToDockTransparency(dtd);
  });
  restoreRow.add_suffix(restoreBtn);
  restoreRow.activatable_widget = restoreBtn;
  group.add(restoreRow);
}

function applyDashToDockTransparency(dtd) {
  const setIf = (key, fn) => { if (hasKey(dtd, key)) { try { fn(); } catch (_e) {} } };
  setIf('transparency-mode', () => dtd.set_string('transparency-mode', 'FIXED'));
  setIf('background-opacity', () => dtd.set_double('background-opacity', 0.0));
  setIf('custom-background-color', () => dtd.set_boolean('custom-background-color', false));
  // Some versions use these keys.
  setIf('background-color', () => {
    try { dtd.set_string('background-color', 'rgb(0,0,0)'); } catch (_e) {}
  });
  setIf('customize-alphas', () => dtd.set_boolean('customize-alphas', true));
  setIf('min-alpha', () => dtd.set_double('min-alpha', 0.0));
  setIf('max-alpha', () => dtd.set_double('max-alpha', 0.0));
  // Keep dock readable by avoiding theme shrink side effects.
  setIf('custom-theme-shrink', () => dtd.set_boolean('custom-theme-shrink', false));
  // Don't force opaque on overview unless key exists and we want glass continuity.
  setIf('opaque-background', () => dtd.set_boolean('opaque-background', false));
}

function restoreDashToDockTransparency(dtd) {
  const resetIf = (key) => { if (hasKey(dtd, key)) { try { dtd.reset(key); } catch (_e) {} } };
  for (const key of [
    'transparency-mode', 'background-opacity', 'custom-background-color', 'background-color',
    'customize-alphas', 'min-alpha', 'max-alpha', 'custom-theme-shrink', 'opaque-background',
  ]) resetIf(key);
}
