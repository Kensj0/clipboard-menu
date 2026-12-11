// Clipboard-meny: sparar historiken över text och skärmbilder som hamnar i urklippet.
// Lyssnar på urklippsändringar via Meta.Selection ("owner-changed"), så ingen polling.
// Klick i menyn gör objektet till aktivt urklipp igen.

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
        this._rebuild();
        this.menu.connect('open-state-changed', (menu, isOpen) => {
            if (isOpen)
                this._rebuild();
        });
    }

    // Anropas när något kopieras (Ctrl+C, skärmbild) eller markeras (musmarkering).
    // type är CLIPBOARD eller PRIMARY.
    onSelectionChanged(type) {
        const clip = St.Clipboard.get_default();
        clip.get_content(type, IMAGE_MIME, (_clip, bytes) => {
            if (bytes && bytes.get_size() > 0 && bytes.get_size() <= MAX_IMAGE_BYTES) {
                this._add({kind: 'image', bytes});
                return;
            }
            clip.get_text(type, (_c, text) => {
                if (text && text.length > 0)
                    this._add({kind: 'text', text});
            });
        });
    }

    _hashOf(entry) {
        if (entry.kind === 'image')
            return GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, entry.bytes);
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
    }

    // Gör valt objekt till aktivt urklipp och flyttar det överst.
    _activate(entry) {
        const clip = St.Clipboard.get_default();
        if (entry.kind === 'image')
            clip.set_content(St.ClipboardType.CLIPBOARD, IMAGE_MIME, entry.bytes);
        else
            clip.set_text(St.ClipboardType.CLIPBOARD, entry.text);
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

            if (entry.kind === 'image') {
                item.add_child(new St.Icon({
                    gicon: Gio.BytesIcon.new(entry.bytes),
                    icon_size: 48,
                    style_class: 'clipboard-menu-thumb',
                }));
            }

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
            if (!this._button)
                return;
            if (selectionType === Meta.SelectionType.SELECTION_CLIPBOARD)
                this._button.onSelectionChanged(St.ClipboardType.CLIPBOARD);
            else if (selectionType === Meta.SelectionType.SELECTION_PRIMARY)
                this._button.onSelectionChanged(St.ClipboardType.PRIMARY);
        });
        this._selection = selection;
    }

    disable() {
        if (this._ownerChangedId) {
            this._selection.disconnect(this._ownerChangedId);
            this._ownerChangedId = null;
        }
        this._selection = null;
        this._button?.destroy();
        this._button = null;
    }
}
