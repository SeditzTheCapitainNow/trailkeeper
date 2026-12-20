// Screens: trail picker, hike screen (map / follow / stats pages), pause menu.
using Toybox.Activity;
using Toybox.Application;
using Toybox.Graphics;
using Toybox.Lang;
using Toybox.Math;
using Toybox.Position;
using Toybox.Sensor;
using Toybox.System;
using Toybox.Timer;
using Toybox.WatchUi;

module TrailMenu {
    var menu = null;
    var sortLat = null;   // where the list was last sorted from
    var sortLon = null;
    var shown = null;     // trail order currently in the menu
    var hasSend = false;

    function build() {
        menu = new WatchUi.Menu2({:title => "TrailKeeper"});
        menu.addItem(new WatchUi.MenuItem("Just record", "No saved trail", "__free", null));
        fill();
        return [menu, new TrailMenuDelegate()];
    }

    // Best position we have: the current fix, else the watch's last known location.
    function here() {
        var h = getHike();
        var info = h.lastInfo;
        if (info == null || info.position == null) { info = Position.getInfo(); }
        if (info == null || info.position == null) { return null; }
        var ll = info.position.toDegrees();
        var lat = ll[0].toFloat();
        var lon = ll[1].toFloat();
        if (lat == 0.0 && lon == 0.0) { return null; }  // no location yet
        return [lat, lon];
    }

    function trailhead(t) {
        var h = t.get("h");
        if (h != null && h.size() >= 2) { return h; }
        var r = t.get("r");
        if (r != null && r.size() >= 2) { return [r[0], r[1]]; }
        return null;
    }

    // Rows for the trail items, nearest trailhead first (phone order if we don't know where we are).
    // Each row: [storage index, name, sub-label]
    function rows() {
        var out = [];
        var trails = Application.Storage.getValue("trails");
        if (trails == null) { return out; }
        var pos = here();
        if (pos != null) { sortLat = pos[0]; sortLon = pos[1]; }
        var n = trails.size();
        var order = new [n];
        var away = new [n];
        for (var i = 0; i < n; i++) {
            order[i] = i;
            var th = trailhead(trails[i]);
            away[i] = (pos != null && th != null) ? Geo.dist(pos[0], pos[1], th[0].toFloat(), th[1].toFloat()) : null;
        }
        if (pos != null) {
            // insertion sort by distance; trails without a location go last
            for (var i = 1; i < n; i++) {
                var k = order[i];
                var j = i - 1;
                while (j >= 0 && farther(away[order[j]], away[k])) {
                    order[j + 1] = order[j];
                    j -= 1;
                }
                order[j + 1] = k;
            }
        }
        for (var i = 0; i < n; i++) {
            var idx = order[i];
            var t = trails[idx];
            var sub = Fmt.dist(t.get("d"));
            if (away[idx] != null) { sub = sub + " - " + Fmt.away(away[idx]); }
            out.add([idx, t.get("n"), sub]);
        }
        return out;
    }

    function fill() {
        var r = rows();
        for (var i = 0; i < r.size(); i++) {
            menu.addItem(new WatchUi.MenuItem(r[i][1], r[i][2], r[i][0], null));
        }
        shown = signature(r);
        var pending = Application.Storage.getValue("pending");
        hasSend = pending != null && pending.size() > 0;
        if (hasSend) {
            menu.addItem(new WatchUi.MenuItem("Send hikes to phone", pending.size().toString() + " waiting", "__send", null));
        }
    }

    function signature(r) {
        var sig = "";
        for (var i = 0; i < r.size(); i++) { sig = sig + r[i][0].toString() + ":" + r[i][1] + "|"; }
        return sig;
    }

    function farther(a, b) {
        if (a == null) { return b != null; }
        if (b == null) { return false; }
        return a > b;
    }

    // Re-sort (new trails from the phone, first GPS fix, or moved a good way).
    // Same order: just update the distances, so the list doesn't jump while scrolling.
    function refresh() {
        if (menu == null) { return; }
        try {
            var r = rows();
            var pending = Application.Storage.getValue("pending");
            var sendNow = pending != null && pending.size() > 0;
            if (signature(r).equals(shown) && sendNow == hasSend) {
                for (var i = 0; i < r.size(); i++) {
                    var item = menu.getItem(i + 1);
                    if (item != null) {
                        item.setSubLabel(r[i][2]);
                        menu.updateItem(item, i + 1);
                    }
                }
            } else {
                while (menu.getItem(1) != null) { menu.deleteItem(1); }
                fill();
            }
            WatchUi.requestUpdate();
        } catch (ex) {
        }
    }

    // Called on each GPS fix while not hiking.
    function onFix(lat, lon) {
        if (menu == null) { return; }
        if (sortLat == null || Geo.dist(sortLat, sortLon, lat, lon) > 800) { refresh(); }
    }
}

class TrailMenuDelegate extends WatchUi.Menu2InputDelegate {
    function initialize() {
        Menu2InputDelegate.initialize();
    }

    function onSelect(item) {
        var id = item.getId();
        var hike = getHike();
        if (hike.state == :done) { hike.state = :idle; hike.discarded = false; hike.track = []; hike.routeLeft = null; hike.offRoute = false; }
        if (id instanceof Lang.String && id.equals("__send")) {
            hike.link.sendPending();
            toast("Sending to phone");
            return;
        }
        if (id instanceof Lang.Number) {
            hike.trail = Application.Storage.getValue("trails")[id];
        } else {
            hike.trail = null;
        }
        WatchUi.pushView(Pages.make(0), new HikeDelegate(0), WatchUi.SLIDE_LEFT);
    }
}

(:map)
function isMono() { return false; }

(:mono)
function isMono() { return true; }

function toast(text) {
    if (WatchUi has :showToast) {
        WatchUi.showToast(text, null);
    }
}

module Fmt {
    function statute() {
        return System.getDeviceSettings().distanceUnits == System.UNIT_STATUTE;
    }
    function dist(m) {
        if (m == null) { return "--"; }
        if (statute()) { return (m / 1609.344).format("%.2f") + " mi"; }
        return (m / 1000.0).format("%.2f") + " km";
    }
    // "1.3 mi away", "here" for under ~100 m
    function away(m) {
        if (m == null) { return ""; }
        if (m < 100) { return "here"; }
        var unit = statute() ? 1609.344 : 1000.0;
        var v = m / unit;
        var u = statute() ? " mi away" : " km away";
        if (v >= 100) { return v.toNumber().toString() + u; }
        return v.format("%.1f") + u;
    }
    function elev(m) {
        if (m == null) { return "--"; }
        if (statute()) { return (m * 3.28084).toNumber().toString() + " ft"; }
        return m.toNumber().toString() + " m";
    }
    function dur(ms) {
        if (ms == null) { return "0:00"; }
        var s = ms / 1000;
        var h = s / 3600;
        var mi = (s % 3600) / 60;
        var se = s % 60;
        if (h > 0) { return h.toString() + ":" + mi.format("%02d") + ":" + se.format("%02d"); }
        return mi.toString() + ":" + se.format("%02d");
    }
    function pace(distM, ms) {
        if (distM == null || ms == null || distM < 50) { return "--"; }
        var unit = statute() ? 1609.344 : 1000.0;
        var sec = (ms / 1000.0) / (distM / unit);
        if (sec > 5999) { return "--"; }
        return (sec / 60).toNumber().toString() + ":" + (sec.toNumber() % 60).format("%02d");
    }
}

// ---------------------------------------------------------------- shared helpers for the hike pages
class Ticker {
    function initialize() {}
    function tick() { Pages.tick(); }
}

module Pages {
    var timer = null;
    var ticker = null;

    function make(page) {
        var h = getHike();
        if (h.state == :done || page == 2) { return new HikeStatsView(); }
        if (page == 1) { return new HikeClockView(); }
        return mapPage();
    }

    // black-and-white screens: any color other than black shows as white
    function col(c) {
        if (isMono() && c != Graphics.COLOR_BLACK && c != Graphics.COLOR_TRANSPARENT) { return Graphics.COLOR_WHITE; }
        return c;
    }

    // current heart rate: from the activity while recording, else straight from the sensor
    function heartRate() {
        var info = Activity.getActivityInfo();
        if (info != null && info.currentHeartRate != null) { return info.currentHeartRate; }
        var si = Sensor.getInfo();
        if (si != null && si.heartRate != null) { return si.heartRate; }
        return null;
    }

    // Instinct: the round window (top right) shows your heart rate
    function drawSub(dc, h) {
        if (!isMono() || !(WatchUi has :getSubscreen)) { return; }
        var b = WatchUi.getSubscreen();
        if (b == null) { return; }
        var cx = b.x + b.width / 2;
        var cy = b.y + b.height / 2;
        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
        dc.fillCircle(cx, cy, b.width / 2);
        dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_TRANSPARENT);
        // small heart
        var r = b.width * 0.065;
        var hy = cy - b.height * 0.27;
        dc.fillCircle(cx - r, hy, r);
        dc.fillCircle(cx + r, hy, r);
        dc.fillPolygon([[cx - 2 * r, hy + r * 0.3], [cx + 2 * r, hy + r * 0.3], [cx, hy + r * 2.6]]);
        var hr = heartRate();
        dc.drawText(cx, cy + b.height * 0.04, Graphics.FONT_SMALL, hr != null ? hr.toString() : "--", Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
        dc.drawText(cx, cy + b.height * 0.31, Graphics.FONT_XTINY, "bpm", Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
    }

    function startTimer() {
        if (timer == null) { timer = new Timer.Timer(); ticker = new Ticker(); }
        timer.stop();
        timer.start(ticker.method(:tick), 1000, true);
    }

    function stopTimer() {
        if (timer != null) { timer.stop(); }
    }

    function tick() {
        var h = getHike();
        if (h.state == :recording && h.liveBuf.size() > 0 && System.getTimer() % 30000 < 1000) {
            h.flushLive();
        }
        h.pollGps();
        h.link.pump();
        WatchUi.requestUpdate();
    }

    function gpsText(h) {
        var q = h.quality;
        var label = q >= 4 ? "GPS good" : q == 3 ? "GPS ready" : q == 2 ? "GPS weak" : q == 1 ? "Last known only" : "Searching";
        return label + " (" + h.gpsMode + ", " + h.fixes.toString() + ")";
    }

    function loc(lat, lon) {
        return new Position.Location({:latitude => lat, :longitude => lon, :format => :degrees});
    }

    (:map)
    function routeLine(route, color, width) {
        var pl = new WatchUi.MapPolyline();
        pl.setColor(color);
        pl.setWidth(width);
        for (var i = 0; i + 1 < route.size(); i += 2) {
            pl.addLocation(loc(route[i], route[i + 1]));
        }
        return pl;
    }

    // Info bars drawn over the map (solid so they stay readable on any map colors)
    function overlay(dc, h) {
        var w = dc.getWidth();
        var ht = dc.getHeight();
        var info = Activity.getActivityInfo();
        dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_BLACK);
        dc.fillRectangle(0, 0, w, ht * 0.15);
        dc.fillRectangle(0, ht * 0.83, w, ht * 0.17);
        dc.setColor(Pages.col(Graphics.COLOR_WHITE), Graphics.COLOR_TRANSPARENT);
        if (h.state == :done) {
            dc.drawText(w / 2, ht * 0.05, Graphics.FONT_XTINY, h.discarded ? "Hike discarded" : "Hike saved", Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(w / 2, ht * 0.85, Graphics.FONT_XTINY, "START for trail list", Graphics.TEXT_JUSTIFY_CENTER);
            return;
        }
        if (h.state == :idle) {
            dc.drawText(w / 2, ht * 0.05, Graphics.FONT_XTINY, h.trail != null ? h.trail.get("n") : "Just record", Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(Pages.col(h.quality >= 3 ? Graphics.COLOR_GREEN : (h.quality == 2 ? Graphics.COLOR_YELLOW : Graphics.COLOR_ORANGE)), Graphics.COLOR_TRANSPARENT);
            dc.drawText(w / 2, ht * 0.845, Graphics.FONT_XTINY, gpsText(h), Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(Pages.col(Graphics.COLOR_WHITE), Graphics.COLOR_TRANSPARENT);
            dc.drawText(w / 2, ht * 0.905, Graphics.FONT_XTINY, h.gpsOk ? "Press START" : "START works any time", Graphics.TEXT_JUSTIFY_CENTER);
            return;
        }
        dc.drawText(w / 2, ht * 0.05, Graphics.FONT_TINY, Fmt.dur(info != null ? info.timerTime : 0), Graphics.TEXT_JUSTIFY_CENTER);
        dc.drawText(w / 2, ht * 0.85, Graphics.FONT_XTINY, Fmt.dist(info != null ? info.elapsedDistance : 0)
            + (h.routeLeft != null ? "  -  " + Fmt.dist(h.routeLeft) + " left" : ""), Graphics.TEXT_JUSTIFY_CENTER);
        if (h.state == :paused) {
            banner(dc, w, ht, "PAUSED", Graphics.COLOR_YELLOW);
        } else if (h.offRoute) {
            banner(dc, w, ht, "OFF TRAIL", Graphics.COLOR_RED);
        }
    }

    function banner(dc, w, ht, text, color) {
        var y = isMono() ? 0.40 : 0.16;   // below the Instinct's round window
        dc.setColor(Pages.col(color), Graphics.COLOR_TRANSPARENT);
        dc.fillRoundedRectangle(w * 0.25, ht * y, w * 0.5, ht * 0.09, 8);
        dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_TRANSPARENT);
        dc.drawText(w / 2, ht * (y + 0.005), Graphics.FONT_TINY, text, Graphics.TEXT_JUSTIFY_CENTER);
    }
}

// Page 0 (watches with maps): the whole trail on the watch's topo map, with a pin where you are.
(:map)
function mapPage() { return new HikeMapView(); }

(:map)
class HikeMapView extends WatchUi.MapView {
    var lastMarker = 0;
    var lastFrame = 0;
    var framed = false;
    var mapFailed = false;

    function initialize() {
        MapView.initialize();
        setMapMode(WatchUi.MAP_MODE_PREVIEW);
        var h = getHike();
        var route = h.trailRoute();
        if (route != null) {
            setPolyline(Pages.routeLine(route, Graphics.COLOR_ORANGE, 4));
        } else if (h.track.size() >= 4) {
            setPolyline(Pages.routeLine(h.track, Graphics.COLOR_BLUE, 4));
        }
        frame();
        var ds = System.getDeviceSettings();
        setScreenVisibleArea(0, 0, ds.screenWidth, ds.screenHeight);
    }

    // Fit the map to the trail (and your position), padded so it clears the info bars.
    function frame() {
        var h = getHike();
        var src = h.trailRoute();
        if (src == null) { src = h.track; }
        var s = 90.0; var n = -90.0; var w = 180.0; var e = -180.0;
        for (var i = 0; i + 1 < src.size(); i += 2) {
            if (src[i] < s) { s = src[i]; }
            if (src[i] > n) { n = src[i]; }
            if (src[i + 1] < w) { w = src[i + 1]; }
            if (src[i + 1] > e) { e = src[i + 1]; }
        }
        if (h.lastInfo != null && h.lastInfo.position != null) {
            var p = h.lastInfo.position.toDegrees();
            if (p[0] < s) { s = p[0]; }
            if (p[0] > n) { n = p[0]; }
            if (p[1] < w) { w = p[1]; }
            if (p[1] > e) { e = p[1]; }
        }
        if (s > n) {
            // no trail and no fix yet: use the watch's last known position, if any
            var last = Position.getInfo();
            if (last == null || last.position == null) { return; }
            var q = last.position.toDegrees();
            if (q[0] == 0 && q[1] == 0) { return; }
            s = q[0]; n = q[0]; w = q[1]; e = q[1];
        }
        var padLat = (n - s) * 0.35 + 0.004;
        var padLon = (e - w) * 0.35 + 0.004;
        try {
            setMapVisibleArea(Pages.loc(n + padLat, w - padLon), Pages.loc(s - padLat, e + padLon));
            framed = true;
        } catch (ex) {
            System.println("frame: " + ex.getErrorMessage());
        }
    }

    function updateMarkers() {
        var h = getHike();
        var markers = [];
        var route = h.trailRoute();
        if (route != null) {
            var start = new WatchUi.MapMarker(Pages.loc(route[0], route[1]));
            start.setIcon(WatchUi.MAP_MARKER_ICON_PIN, 0, 0);
            start.setLabel("Start");
            markers.add(start);
        }
        if (h.lastInfo != null && h.lastInfo.position != null) {
            var you = new WatchUi.MapMarker(h.lastInfo.position);
            you.setIcon(WatchUi.MAP_MARKER_ICON_PIN, 0, 0);
            you.setLabel("You");
            markers.add(you);
        }
        // an empty marker list makes the map throw; only set markers once the map has an area
        if (!framed || markers.size() == 0) { return; }
        try {
            setMapMarker(markers);
        } catch (ex) {
            System.println("markers: " + ex.getErrorMessage());
        }
    }

    function onShow() {
        Pages.startTimer();
        updateMarkers();
    }

    function onHide() {
        Pages.stopTimer();
    }

    function onUpdate(dc) {
        var h = getHike();
        var now = System.getTimer();
        // keep "Just record" framed around the growing track
        if (!framed || (h.trailRoute() == null && now - lastFrame > 15000)) {
            lastFrame = now;
            frame();
        }
        if (!framed) {
            dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_BLACK);
            dc.clear();
            Pages.overlay(dc, h);
            dc.setColor(Pages.col(Graphics.COLOR_LT_GRAY), Graphics.COLOR_TRANSPARENT);
            dc.drawText(dc.getWidth() / 2, dc.getHeight() / 2, Graphics.FONT_SMALL, "Map appears\nonce GPS locks", Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
            return;
        }
        if (now - lastMarker > 5000) {
            lastMarker = now;
            updateMarkers();
        }
        if (!mapFailed) {
            try {
                MapView.onUpdate(dc);
            } catch (ex) {
                mapFailed = true;
                System.println("map: " + ex.getErrorMessage());
            }
        }
        if (mapFailed) {
            dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_BLACK);
            dc.clear();
            dc.setColor(Pages.col(Graphics.COLOR_LT_GRAY), Graphics.COLOR_TRANSPARENT);
            dc.drawText(dc.getWidth() / 2, dc.getHeight() / 2, Graphics.FONT_SMALL, "Map unavailable\n(DOWN for stats)", Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
        }
        Pages.overlay(dc, h);
    }
}

// Page 0 on watches without maps (Instinct 2): the trail as a thin dashed line, where you've
// been as a thick line and an arrow (or dot) for you, north up, fitted to the trail.
(:mono)
function mapPage() { return new TrackView(); }

(:mono)
class TrackView extends WatchUi.View {
    function initialize() {
        View.initialize();
    }

    function onShow() {
        Pages.startTimer();
    }

    function onHide() {
        Pages.stopTimer();
    }

    function onUpdate(dc) {
        var h = getHike();
        var w = dc.getWidth();
        var ht = dc.getHeight();
        var info = Activity.getActivityInfo();
        dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_BLACK);
        dc.clear();
        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);

        // drawing area below the round window
        var ax = 8.0; var ay = ht * 0.37; var aw = w - 16.0; var ah = ht * 0.47;
        var route = h.trailRoute();
        var here = null;
        if (h.lastInfo != null && h.lastInfo.position != null) { here = h.lastInfo.position.toDegrees(); }
        if (here == null) {
            var last = Position.getInfo();
            if (last != null && last.position != null) {
                var q = last.position.toDegrees();
                if (q[0] != 0 || q[1] != 0) { here = q; }
            }
        }
        var s = 90.0; var n = -90.0; var wl = 180.0; var e = -180.0;
        var srcs = [route, h.track];
        for (var k = 0; k < 2; k++) {
            var src = srcs[k];
            if (src == null) { continue; }
            for (var i = 0; i + 1 < src.size(); i += 2) {
                if (src[i] < s) { s = src[i]; }
                if (src[i] > n) { n = src[i]; }
                if (src[i + 1] < wl) { wl = src[i + 1]; }
                if (src[i + 1] > e) { e = src[i + 1]; }
            }
        }
        if (here != null) {
            if (here[0] < s) { s = here[0]; }
            if (here[0] > n) { n = here[0]; }
            if (here[1] < wl) { wl = here[1]; }
            if (here[1] > e) { e = here[1]; }
        }
        if (s > n) {
            dc.drawText(w / 2, ht * 0.58, Graphics.FONT_SMALL, "Track appears\nonce GPS locks", Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
        } else {
            var midLat = (s + n) / 2.0;
            var kx = Math.cos(midLat * Math.PI / 180.0);
            var dLat = n - s; var dLon = (e - wl) * kx;
            if (dLat < 0.002) { var c = (s + n) / 2.0; s = c - 0.001; n = c + 0.001; dLat = 0.002; }
            if (dLon < 0.002) { var c2 = (wl + e) / 2.0; wl = c2 - 0.001 / kx; e = c2 + 0.001 / kx; dLon = 0.002; }
            var sc = aw / dLon;
            if (ah / dLat < sc) { sc = ah / dLat; }
            var ox = ax + (aw - dLon * sc) / 2.0;
            var oy = ay + (ah - dLat * sc) / 2.0;
            var p = [ox, oy, sc, kx, wl, n];
            // the saved trail: thin dashed line, start as a small square
            if (route != null) {
                dc.setPenWidth(1);
                for (var i = 2; i + 1 < route.size(); i += 2) {
                    if ((i / 2) % 2 == 0) { continue; }
                    dc.drawLine(px(p, route[i - 1]), py(p, route[i - 2]), px(p, route[i + 1]), py(p, route[i]));
                }
                dc.fillRectangle(px(p, route[1]) - 3, py(p, route[0]) - 3, 7, 7);
            }
            // where you've been: thick line
            var tr = h.track;
            if (tr.size() >= 4) {
                dc.setPenWidth(3);
                for (var i = 2; i + 1 < tr.size(); i += 2) {
                    dc.drawLine(px(p, tr[i - 1]), py(p, tr[i - 2]), px(p, tr[i + 1]), py(p, tr[i]));
                }
                dc.setPenWidth(1);
            }
            // you: arrow pointing where you're heading, or a ringed dot
            if (here != null) {
                var x = px(p, here[1]);
                var y = py(p, here[0]);
                var hd = (h.lastInfo != null && h.lastInfo.heading != null && h.lastInfo.speed != null && h.lastInfo.speed > 0.4) ? h.lastInfo.heading : null;
                if (hd != null) {
                    var sn = Math.sin(hd); var cs = Math.cos(hd);
                    dc.fillPolygon([
                        [x + 9 * sn, y - 9 * cs],
                        [x - 6 * cs - 5 * sn, y - 6 * sn + 5 * cs],
                        [x - 2 * sn, y + 2 * cs],
                        [x + 6 * cs - 5 * sn, y + 6 * sn + 5 * cs]
                    ]);
                } else {
                    dc.fillCircle(x, y, 4);
                    dc.drawCircle(x, y, 7);
                }
            }
        }

        // top left: hike time (or what to do), state underneath
        var top = "";
        var under = "";
        if (h.state == :idle) {
            top = h.trail != null ? h.trail.get("n") : "Just record";
            if (top.length() > 14) { top = top.substring(0, 14); }
            under = h.gpsOk ? "START to begin" : "Finding GPS";
        } else if (h.state == :done) {
            top = h.discarded ? "Discarded" : "Saved";
        } else {
            top = Fmt.dur(info != null ? info.timerTime : 0);
            under = h.state == :paused ? "PAUSED" : (h.offRoute ? "OFF TRAIL" : "");
        }
        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
        dc.drawText(10, ht * 0.08, h.state == :recording || h.state == :paused ? Graphics.FONT_MEDIUM : Graphics.FONT_XTINY, top, Graphics.TEXT_JUSTIFY_LEFT);
        if (!under.equals("")) {
            if (h.offRoute || h.state == :paused) {
                dc.fillRoundedRectangle(8, ht * 0.255, w * 0.52, ht * 0.09, 5);
                dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_TRANSPARENT);
            }
            dc.drawText(12, ht * 0.26, Graphics.FONT_XTINY, under, Graphics.TEXT_JUSTIFY_LEFT);
            dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
        }
        // bottom: distance so far
        if (h.state != :idle) {
            dc.drawText(w / 2, ht * 0.86, Graphics.FONT_XTINY, Fmt.dist(info != null ? info.elapsedDistance : 0)
                + (h.routeLeft != null ? " - " + Fmt.dist(h.routeLeft) + " left" : ""), Graphics.TEXT_JUSTIFY_CENTER);
        } else {
            dc.drawText(w / 2, ht * 0.86, Graphics.FONT_XTINY, Pages.gpsText(h), Graphics.TEXT_JUSTIFY_CENTER);
        }
        Pages.drawSub(dc, h);
    }

    function px(p, lon) { return p[0] + (lon - p[4]) * p[3] * p[2]; }
    function py(p, lat) { return p[1] + (p[5] - lat) * p[2]; }
}

// Page 1: clock. Time of day in the middle; heart rate, distance, elevation gain and hike time around it.
class HikeClockView extends WatchUi.View {
    function initialize() {
        View.initialize();
    }

    function onShow() {
        Pages.startTimer();
    }

    function onHide() {
        Pages.stopTimer();
    }

    function onUpdate(dc) {
        var h = getHike();
        var w = dc.getWidth();
        var ht = dc.getHeight();
        var info = Activity.getActivityInfo();
        dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_BLACK);
        dc.clear();

        var mono = isMono();
        // heart rate (top; top-left on the Instinct)
        var hr = (info != null && info.currentHeartRate != null) ? info.currentHeartRate.toString() : "--";
        if (mono) {
            // heart rate is in the round window; top left shows what's left of the trail
            dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
            if (h.routeLeft != null) {
                dc.drawText(w * 0.08, ht * 0.12, Graphics.FONT_XTINY, "LEFT", Graphics.TEXT_JUSTIFY_LEFT);
                dc.drawText(w * 0.08, ht * 0.20, Graphics.FONT_SMALL, Fmt.dist(h.routeLeft), Graphics.TEXT_JUSTIFY_LEFT);
            }
        } else {
            var hx = w / 2 - w * 0.10;
            var hy = ht * 0.175;
            dc.setColor(Pages.col(Graphics.COLOR_RED), Graphics.COLOR_TRANSPARENT);
            dc.fillCircle(hx, hy, w * 0.018);
            dc.setColor(Pages.col(Graphics.COLOR_WHITE), Graphics.COLOR_TRANSPARENT);
            dc.drawText(hx + w * 0.04, hy, Graphics.FONT_SMALL, hr, Graphics.TEXT_JUSTIFY_LEFT | Graphics.TEXT_JUSTIFY_VCENTER);
        }

        // time of day (center), following the watch's 12/24-hour setting
        var ct = System.getClockTime();
        var hour = ct.hour;
        var suffix = "";
        if (!System.getDeviceSettings().is24Hour) {
            suffix = hour < 12 ? "AM" : "PM";
            hour = hour % 12;
            if (hour == 0) { hour = 12; }
        }
        var clock = hour.toString() + ":" + ct.min.format("%02d");
        dc.setColor(Pages.col(Graphics.COLOR_WHITE), Graphics.COLOR_TRANSPARENT);
        dc.drawText(w / 2, ht * (mono ? 0.47 : 0.42), mono ? Graphics.FONT_NUMBER_HOT : Graphics.FONT_NUMBER_THAI_HOT, clock, Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
        if (!suffix.equals("")) {
            dc.setColor(Pages.col(Graphics.COLOR_LT_GRAY), Graphics.COLOR_TRANSPARENT);
            dc.drawText(w / 2, ht * (mono ? 0.60 : 0.555), Graphics.FONT_XTINY, suffix, Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
        }

        // distance and elevation gain (left / right)
        var cols = [
            ["DISTANCE", Fmt.dist(info != null ? info.elapsedDistance : 0), w * 0.31],
            ["ASCENT", Fmt.elev(info != null ? info.totalAscent : null), w * 0.69]
        ];
        for (var i = 0; i < cols.size(); i++) {
            dc.setColor(Pages.col(Graphics.COLOR_LT_GRAY), Graphics.COLOR_TRANSPARENT);
            dc.drawText(cols[i][2], ht * (mono ? 0.67 : 0.635), Graphics.FONT_XTINY, cols[i][0], Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
            dc.setColor(Pages.col(Graphics.COLOR_WHITE), Graphics.COLOR_TRANSPARENT);
            dc.drawText(cols[i][2], ht * (mono ? 0.735 : 0.70), Graphics.FONT_SMALL, cols[i][1], Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
        }

        // how long the hike has been going (bottom); includes paused time
        var total = 0;
        if (info != null) {
            total = info.elapsedTime != null ? info.elapsedTime : (info.timerTime != null ? info.timerTime : 0);
        }
        dc.setColor(Pages.col(Graphics.COLOR_LT_GRAY), Graphics.COLOR_TRANSPARENT);
        dc.drawText(w / 2, ht * (mono ? 0.83 : 0.80), Graphics.FONT_XTINY, "HIKE TIME", Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
        dc.setColor(Pages.col(h.state == :paused ? Graphics.COLOR_YELLOW : Graphics.COLOR_GREEN), Graphics.COLOR_TRANSPARENT);
        dc.drawText(w / 2, ht * (mono ? 0.905 : 0.865), Graphics.FONT_SMALL, Fmt.dur(total), Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);

        if (h.state == :paused) {
            Pages.banner(dc, w, ht, "PAUSED", Graphics.COLOR_YELLOW);
        } else if (h.offRoute) {
            Pages.banner(dc, w, ht, "OFF TRAIL", Graphics.COLOR_RED);
        }
        Pages.drawSub(dc, h);
    }
}

// Page 2: big numbers (also the "hike saved" screen).
class HikeStatsView extends WatchUi.View {
    function initialize() {
        View.initialize();
    }

    function onShow() {
        Pages.startTimer();
    }

    function onHide() {
        Pages.stopTimer();
    }

    function onUpdate(dc) {
        var h = getHike();
        var w = dc.getWidth();
        var ht = dc.getHeight();
        dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_BLACK);
        dc.clear();
        var dy = isMono() ? 0.05 : 0.0;
        if (h.state == :done) {
            Pages.drawSub(dc, h);
            if (h.discarded) {
                dc.setColor(Pages.col(Graphics.COLOR_ORANGE), Graphics.COLOR_TRANSPARENT);
                dc.drawText(w / 2, ht * (0.36 + dy), Graphics.FONT_MEDIUM, "Hike discarded", Graphics.TEXT_JUSTIFY_CENTER);
                dc.setColor(Pages.col(Graphics.COLOR_LT_GRAY), Graphics.COLOR_TRANSPARENT);
                dc.drawText(w / 2, ht * (0.50 + dy), Graphics.FONT_XTINY, "Nothing was saved to Garmin\nConnect or TrailKeeper", Graphics.TEXT_JUSTIFY_CENTER);
            } else {
                dc.setColor(Pages.col(Graphics.COLOR_GREEN), Graphics.COLOR_TRANSPARENT);
                dc.drawText(w / 2, ht * (0.36 + dy), Graphics.FONT_MEDIUM, "Hike saved", Graphics.TEXT_JUSTIFY_CENTER);
                var p = Application.Storage.getValue("pending");
                var waiting = p != null && p.size() > 0;
                var left = h.link.trackLeft();
                var msg = "Sent to TrailKeeper";
                if (waiting && !h.link.phoneConnected()) { msg = "Phone not connected\nWill send when it is"; }
                else if (waiting && left > 0) { msg = "Sending to phone...\n" + left.toString() + " left - keep app open"; }
                else if (waiting) { msg = "Waiting for TrailKeeper\nOpen the phone app"; }
                dc.setColor(Pages.col(waiting ? Graphics.COLOR_YELLOW : Graphics.COLOR_LT_GRAY), Graphics.COLOR_TRANSPARENT);
                dc.drawText(w / 2, ht * (0.50 + dy), Graphics.FONT_XTINY, msg, Graphics.TEXT_JUSTIFY_CENTER);
            }
            dc.setColor(Pages.col(Graphics.COLOR_WHITE), Graphics.COLOR_TRANSPARENT);
            dc.drawText(w / 2, ht * (0.72 + dy), Graphics.FONT_XTINY, "START for trail list", Graphics.TEXT_JUSTIFY_CENTER);
            return;
        }
        var info = Activity.getActivityInfo();
        var rows = [
            ["TIME", Fmt.dur(info != null ? info.timerTime : 0)],
            ["DISTANCE", Fmt.dist(info != null ? info.elapsedDistance : 0)],
            ["ASCENT", Fmt.elev(info != null ? info.totalAscent : null)],
            ["PACE", Fmt.pace(info != null ? info.elapsedDistance : null, info != null ? info.timerTime : null)],
            ["HEART RATE", (info != null && info.currentHeartRate != null) ? info.currentHeartRate.toString() : "--"],
            [h.routeLeft != null ? "LEFT ON TRAIL" : "ELEVATION", h.routeLeft != null ? Fmt.dist(h.routeLeft) : Fmt.elev(info != null ? info.altitude : null)]
        ];
        for (var i = 0; i < rows.size(); i++) {
            var x = (i % 2) == 0 ? w * 0.30 : w * 0.70;
            var y = isMono() ? ht * (0.36 + (i / 2) * 0.20) : ht * (0.20 + (i / 2) * 0.22);
            dc.setColor(Pages.col(Graphics.COLOR_LT_GRAY), Graphics.COLOR_TRANSPARENT);
            dc.drawText(x, y, Graphics.FONT_XTINY, rows[i][0], Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(Pages.col(Graphics.COLOR_WHITE), Graphics.COLOR_TRANSPARENT);
            dc.drawText(x, y + ht * 0.06, Graphics.FONT_SMALL, rows[i][1], Graphics.TEXT_JUSTIFY_CENTER);
        }
        if (h.state == :paused) {
            Pages.banner(dc, w, ht, "PAUSED", Graphics.COLOR_YELLOW);
        } else if (h.offRoute) {
            Pages.banner(dc, w, ht, "OFF TRAIL", Graphics.COLOR_RED);
        }
        Pages.drawSub(dc, h);
    }
}

class HikeDelegate extends WatchUi.BehaviorDelegate {
    var page;

    function initialize(p) {
        BehaviorDelegate.initialize();
        page = p;
    }

    // START button: start / pause (pause opens the Resume/Save/Discard menu)
    function onSelect() {
        var h = getHike();
        if (h.state == :idle) {
            h.start();
        } else if (h.state == :recording) {
            h.pause();
            showPauseMenu();
        } else if (h.state == :paused) {
            showPauseMenu();
        } else if (h.state == :done) {
            WatchUi.popView(WatchUi.SLIDE_RIGHT);
        }
        WatchUi.requestUpdate();
        return true;
    }

    // ignore screen taps so a brush against the screen can't pause the hike
    function onTap(evt) {
        return true;
    }

    // BACK/LAP while recording: mark a photo spot
    function onBack() {
        var h = getHike();
        if (h.state == :recording) {
            h.mark();
            toast("Photo spot marked");
            return true;
        }
        if (h.state == :paused) {
            showPauseMenu();
            return true;
        }
        return false;
    }

    function go(p, transition) {
        page = p;
        WatchUi.switchToView(Pages.make(p), new HikeDelegate(p), transition);
    }

    function onNextPage() {
        go((page + 1) % 3, WatchUi.SLIDE_UP);
        return true;
    }

    function onPreviousPage() {
        go((page + 2) % 3, WatchUi.SLIDE_DOWN);
        return true;
    }

    function showPauseMenu() {
        var menu = new WatchUi.Menu2({:title => "Paused"});
        menu.addItem(new WatchUi.MenuItem("Resume", null, :resume, null));
        menu.addItem(new WatchUi.MenuItem("Save", "Garmin Connect + TrailKeeper", :save, null));
        menu.addItem(new WatchUi.MenuItem("Discard", null, :discard, null));
        WatchUi.pushView(menu, new PauseMenuDelegate(), WatchUi.SLIDE_UP);
    }
}

class PauseMenuDelegate extends WatchUi.Menu2InputDelegate {
    function initialize() {
        Menu2InputDelegate.initialize();
    }

    function onSelect(item) {
        var h = getHike();
        var id = item.getId();
        if (id == :resume) {
            h.resume();
            WatchUi.popView(WatchUi.SLIDE_DOWN);
        } else if (id == :save) {
            h.finish(true);
            WatchUi.popView(WatchUi.SLIDE_DOWN);
            WatchUi.switchToView(new HikeStatsView(), new HikeDelegate(2), WatchUi.SLIDE_IMMEDIATE);
        } else if (id == :discard) {
            var dlg = new WatchUi.Confirmation("Discard this hike?");
            WatchUi.pushView(dlg, new DiscardDelegate(), WatchUi.SLIDE_UP);
        }
        WatchUi.requestUpdate();
    }

    function onBack() {
        getHike().resume();
        WatchUi.popView(WatchUi.SLIDE_DOWN);
    }
}

class DiscardDelegate extends WatchUi.ConfirmationDelegate {
    function initialize() {
        ConfirmationDelegate.initialize();
    }

    function onResponse(response) {
        if (response == WatchUi.CONFIRM_YES) {
            getHike().finish(false);
            WatchUi.popView(WatchUi.SLIDE_IMMEDIATE);   // close the pause menu
            WatchUi.switchToView(new HikeStatsView(), new HikeDelegate(2), WatchUi.SLIDE_IMMEDIATE);
        }
        return true;
    }
}
