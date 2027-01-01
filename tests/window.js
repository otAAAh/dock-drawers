// SPDX-License-Identifier: GPL-2.0-or-later
// Minimal test app: one window whose Wayland app id is the first argument.
import Gtk from 'gi://Gtk?version=4.0';

const [id] = ARGV;
const app = new Gtk.Application({application_id: id});
app.connect('activate', () => {
    new Gtk.ApplicationWindow({application: app, title: id, default_width: 300}).present();
});
app.run([]);
