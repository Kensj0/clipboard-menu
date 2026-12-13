// Clipboard-meny: sparar historiken över text och skärmbilder som hamnar i urklippet.
// Lyssnar på urklippsändringar via Meta.Selection ("owner-changed"), så ingen polling.
// Klick i menyn gör objektet till aktivt urklipp igen.
// Fel loggas till ~/.local/state/clipboard-menu/log.txt (innehåll loggas aldrig).

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const MAX_ENTRIES = 30;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const PREVIEW_CHARS = 80;
const IMAGE_MIME = 'image/png';
// Så här många första byte måste vara PNG-signaturen för att räknas som bild
const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
// Ignorera urklippsändringar som vi själva orsakat under så här lång tid (ms)
const SELF_SET_WINDOW_MS = 1000;

const LOG_DIR = GLib.build_filenamev([GLib.get_user_state_dir(), 'clipboard-menu']);
const LOG_PATH = GLib.build_filenamev([LOG_DIR, 'log.txt']);
const SETTINGS_PATH = GLib.build_filenamev([LOG_DIR, 'settings.json']);
const CLICK_PATH = GLib.build_filenamev([LOG_DIR, 'click.wav']);
// Minsta tid mellan två klick (ms), så att markering inte låter som en skrällig serie
const CLICK_DEBOUNCE_MS = 150;

// Ett kort, diskret klick (40 ms, 1800 Hz, avtonande) som WAV-fil
function makeClickWav() {
    const rate = 22050;
    const n = Math.floor(rate * 0.04);
    const data = new Uint8Array(44 + n * 2);
    const dv = new DataView(data.buffer);
    const ascii = (offset, s) => {
        for (let i = 0; i < s.length; i++)
            data[offset + i] = s.charCodeAt(i);
    };
    ascii(0, 'RIFF');
    dv.setUint32(4, 36 + n * 2, true);
    ascii(8, 'WAVE');
    ascii(12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true);
    dv.setUint32(24, rate, true);
    dv.setUint32(28, rate * 2, true);
    dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true);
    ascii(36, 'data');
    dv.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
        const t = i / rate;
        const s = Math.sin(2 * Math.PI * 1800 * t) * Math.exp(-t * 120) * 0.3;
        dv.setInt16(44 + i * 2, Math.round(s * 32767), true);
    }
    return data;
}

function log(message) {
    try {
        GLib.mkdir_with_parents(LOG_DIR, 0o755);
        const line = `${GLib.DateTime.new_now_local().format('%Y-%m-%d %H:%M:%S')}\t${message}\n`;
        const file = Gio.File.new_for_path(LOG_PATH);
        const stream = file.append_to(Gio.FileCreateFlags.NONE, null);
        stream.write_all(new TextEncoder().encode(line), null);
        stream.close(null);
    } catch (e) {
        // Loggningen får aldrig krascha tillägget
    }
}

function loadSettings() {
    try {
        const [ok, contents] = GLib.file_get_contents(SETTINGS_PATH);
        if (ok)
            return JSON.parse(new TextDecoder().decode(contents));
    } catch (e) {
        // Saknas eller är trasig: använd standardvärden
    }
    return {};
}

function saveSettings(settings) {
    try {
        GLib.mkdir_with_parents(LOG_DIR, 0o755);
        GLib.file_set_contents(SETTINGS_PATH, JSON.stringify(settings));
    } catch (e) {
        log(`kunde inte spara inställningar: ${e}`);
    }
}

function isPng(data) {
    if (!data || data.length < PNG_SIGNATURE.length)
        return false;
    return PNG_SIGNATURE.every((b, i) => data[i] === b);
}

const ClipboardButton = GObject.registerClass(
class ClipboardButton extends PanelMenu.Button {
    _init() {
        super._init(0.5, 'Clipboard');
        this.add_child(new St.Label({
            text: 'Clipboard',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        // Historiken ligger i minnet: den försvinner när skalet startas om.
        this._entries = [];
        this._destroyed = false;
        this._ignoreUntil = 0;
        this._lastClick = 0;
        this._soundOn = loadSettings().soundOn !== false;
        this._rebuild();
        this.menu.connect('open-state-changed', (menu, isOpen) => {
            if (isOpen)
                this._rebuild();
        });
    }

    destroy() {
        this._destroyed = true;
        super.destroy();
    }

    // Anropas när något kopieras (Ctrl+C, skärmbild) eller markeras (musmarkering).
    // type är CLIPBOARD eller PRIMARY. Text kontrolleras först.
    onSelectionChanged(type) {
        if (this._destroyed || Date.now() < this._ignoreUntil)
            return;
        try {
            const clip = St.Clipboard.get_default();
            clip.get_text(type, (_c, text) => {
                try {
                    if (this._destroyed)
                        return;
                    if (text && text.length > 0) {
                        this._add({kind: 'text', text});
                        // En markering ska gå till urklippet, så att Ctrl+V klistrar in den
                        if (type === St.ClipboardType.PRIMARY)
                            this._setClipboardText(text, 'markering');
                        return;
                    }
                    // Ingen text: kolla efter PNG-bild (bara för Ctrl+C-urklippet)
                    if (type !== St.ClipboardType.CLIPBOARD)
                        return;
                    clip.get_content(type, IMAGE_MIME, (_c2, bytes) => {
                        try {
                            if (this._destroyed)
                                return;
                            if (!bytes)
                                return;
                            // Kopiera: GNOME frigör 'bytes' när callbacken är klar.
                            const data = bytes.toArray();
                            const size = data.length;
                            if (size === 0 || size > MAX_IMAGE_BYTES) {
                                log(`bild ignorerad: storlek ${size}`);
                                return;
                            }
                            if (!isPng(data)) {
                                log('bild ignorerad: ingen PNG-signatur');
                                return;
                            }
                            this._add({kind: 'image', bytes: data});
                        } catch (e) {
                            log(`fel vid bildkontroll: ${e}`);
                        }
                    });
                } catch (e) {
                    log(`fel vid textkontroll: ${e}`);
                }
            });
        } catch (e) {
            log(`fel vid urklippsändring: ${e}`);
        }
    }

    _hashOf(entry) {
        if (entry.kind === 'image')
            return GLib.compute_checksum_for_data(GLib.ChecksumType.SHA256, entry.bytes);
        return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, entry.text, -1);
    }

    _add(entry) {
        entry.hash = this._hashOf(entry);
        entry.time = GLib.DateTime.new_now_local().format('%H:%M:%S');
        // Samma sak som senast kopierades: inget nytt objekt
        if (this._entries.length > 0 && this._entries[0].hash === entry.hash)
            return;
        this._entries = this._entries.filter(e => e.hash !== entry.hash);
        this._entries.unshift(entry);
        if (this._entries.length > MAX_ENTRIES)
            this._entries.length = MAX_ENTRIES;
        log(`lagrat: ${entry.kind}${entry.kind === 'text' ? ` (${entry.text.length} tecken)` : ''}`);
        this._playClick();
    }

    // Spelar det korta klicket om ljudet är på. Sparar WAV-filen första gången.
    _playClick() {
        if (!this._soundOn)
            return;
        const now = Date.now();
        if (now - this._lastClick < CLICK_DEBOUNCE_MS)
            return;
        this._lastClick = now;
        try {
            if (!GLib.file_test(CLICK_PATH, GLib.FileTest.EXISTS)) {
                GLib.mkdir_with_parents(LOG_DIR, 0o755);
                Gio.File.new_for_path(CLICK_PATH).replace_contents(
                    makeClickWav(), null, false, Gio.FileCreateFlags.NONE, null);
            }
            const proc = Gio.Subprocess.new(
                ['pw-play', CLICK_PATH],
                Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
            proc.wait_async(null, () => {});
        } catch (e) {
            log(`fel vid klickljud: ${e}`);
        }
    }

    // Sätter Ctrl+V-urklippet till texten. GNOME:s egen set_text höll inte kvar texten
    // på den här datorn, så vi använder xclip.
    // Sätter både Ctrl+V-urklippet (clipboard) och mittenknappens buffert (primary),
    // så att Ctrl+V och mushjulet ger samma text.
    _setClipboardText(text, reason) {
        try {
            this._ignoreUntil = Date.now() + SELF_SET_WINDOW_MS;
            for (const selection of ['clipboard', 'primary']) {
                const proc = Gio.Subprocess.new(
                    ['xclip', '-selection', selection],
                    Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
                proc.communicate_utf8_async(text, null, (p, res) => {
                    try {
                        p.communicate_utf8_finish(res);
                    } catch (e) {
                        log(`xclip-fel (${selection}): ${e}`);
                    }
                });
            }
            log(`urklipp satt (${reason}, ${text.length} tecken)`);
        } catch (e) {
            log(`fel vid urklippssättning: ${e}`);
        }
    }

    // Sätter PNG-bild i Ctrl+V-urklippet med xclip (samma väg som text, så inget frysningsrisk).
    _setClipboardImage(bytes) {
        try {
            this._ignoreUntil = Date.now() + SELF_SET_WINDOW_MS;
            const proc = Gio.Subprocess.new(
                ['xclip', '-selection', 'clipboard', '-t', IMAGE_MIME],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
            proc.communicate_async(GLib.Bytes.new(bytes), null, (p, res) => {
                try {
                    p.communicate_finish(res);
                } catch (e) {
                    log(`xclip-fel (bild): ${e}`);
                }
            });
            log(`urklipp satt (bild, ${bytes.length} byte)`);
        } catch (e) {
            log(`fel vid bildurklipp: ${e}`);
        }
    }

    // Gör valt objekt till aktivt urklipp och flyttar det överst.
    _activate(entry) {
        if (entry.kind === 'image')
            this._setClipboardImage(entry.bytes);
        else
            this._setClipboardText(entry.text, 'aktivering');
        this._entries = this._entries.filter(e => e !== entry);
        this._entries.unshift(entry);
        this.menu.close();
    }

    _previewOf(entry) {
        if (entry.kind === 'image')
            return 'Skärmbild';
        const oneLine = entry.text.trim().replace(/\s+/g, ' ');
        return oneLine.length > PREVIEW_CHARS
            ? oneLine.slice(0, PREVIEW_CHARS) + '…'
            : oneLine;
    }

    _rebuild() {
        this.menu.removeAll();

        if (this._entries.length === 0) {
            this.menu.addMenuItem(new PopupMenu.PopupMenuItem('Inget i urklipp ännu', {reactive: false}));
        }

        this._entries.forEach((entry, index) => {
            const item = new PopupMenu.PopupBaseMenuItem();
            // Prick framför det som ligger i urklippet just nu
            if (index === 0)
                item.setOrnament(PopupMenu.Ornament.DOT);

            const box = new St.BoxLayout({vertical: true, x_expand: true});
            box.add_child(new St.Label({text: this._previewOf(entry)}));
            box.add_child(new St.Label({
                text: entry.time,
                style: 'font-size: 0.75em; opacity: 0.6;',
            }));
            item.add_child(box);

            item.connect('activate', () => this._activate(entry));
            this.menu.addMenuItem(item);
        });

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const sound = new PopupMenu.PopupSwitchMenuItem('Klickljud vid kopiering', this._soundOn);
        sound.connect('toggled', (item, state) => {
            this._soundOn = state;
            saveSettings({soundOn: state});
        });
        this.menu.addMenuItem(sound);
        const clear = new PopupMenu.PopupMenuItem('Töm historiken');
        clear.connect('activate', () => {
            this._entries = [];
            this._rebuild();
        });
        this.menu.addMenuItem(clear);
    }
});

export default class ClipboardMenuExtension extends Extension {
    enable() {
        this._button = new ClipboardButton();
        Main.panel.addToStatusArea(this.uuid, this._button, Main.sessionMode.panel.left.length, 'left');

        const selection = global.display.get_selection();
        this._ownerChangedId = selection.connect('owner-changed', (sel, selectionType) => {
            try {
                if (!this._button)
                    return;
                if (selectionType === Meta.SelectionType.SELECTION_CLIPBOARD)
                    this._button.onSelectionChanged(St.ClipboardType.CLIPBOARD);
                else if (selectionType === Meta.SelectionType.SELECTION_PRIMARY)
                    this._button.onSelectionChanged(St.ClipboardType.PRIMARY);
            } catch (e) {
                log(`fel i owner-changed: ${e}`);
            }
        });
        this._selection = selection;
        log('tillägget aktiverat');
    }

    disable() {
        if (this._ownerChangedId) {
            this._selection.disconnect(this._ownerChangedId);
            this._ownerChangedId = null;
        }
        this._selection = null;
        this._button?.destroy();
        this._button = null;
        log('tillägget avaktiverat');
    }
}
