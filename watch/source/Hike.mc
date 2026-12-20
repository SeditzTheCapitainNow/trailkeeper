// Hike recording (FIT activity + TrailKeeper track) and the phone link.
using Toybox.Activity;
using Toybox.ActivityRecording;
using Toybox.Application;
using Toybox.Attention;
using Toybox.Communications;
using Toybox.Lang;
using Toybox.Math;
using Toybox.Position;
using Toybox.System;
using Toybox.Time;
using Toybox.Timer;
using Toybox.WatchUi;

const CHUNK = 100;          // points per stored chunk
const MIN_STEP_M = 8.0;     // only keep a point after moving this far
const OFF_ROUTE_M = 60.0;

// ---------------------------------------------------------------- geometry helpers
module Geo {
    function dist(lat1, lon1, lat2, lon2) {
        var k = Math.PI / 180.0;
        var x = (lon2 - lon1) * k * Math.cos((lat1 + lat2) * 0.5 * k);
        var y = (lat2 - lat1) * k;
        return Math.sqrt(x * x + y * y) * 6371000.0;
    }

    // Distance (m) from a point to a flat [lat,lon,lat,lon,...] polyline, and how far along it.
    function toRoute(lat, lon, r) {
        var best = 1.0e12;
        var along = 0.0;
        var bestAlong = 0.0;
        var k = Math.PI / 180.0;
        var c = Math.cos(lat * k) * 6371000.0 * k;
        var m = 6371000.0 * k;
        var n = r.size() / 2;
        for (var i = 0; i < n - 1; i++) {
            var ax = (r[2 * i + 1] - lon) * c;
            var ay = (r[2 * i] - lat) * m;
            var bx = (r[2 * i + 3] - lon) * c;
            var by = (r[2 * i + 2] - lat) * m;
            var dx = bx - ax;
            var dy = by - ay;
            var l2 = dx * dx + dy * dy;
            var t = 0.0;
            if (l2 > 0) {
                t = -(ax * dx + ay * dy) / l2;
                if (t < 0) { t = 0.0; }
                if (t > 1) { t = 1.0; }
            }
            var px = ax + t * dx;
            var py = ay + t * dy;
            var d = Math.sqrt(px * px + py * py);
            var seg = Math.sqrt(l2);
            if (d < best) {
                best = d;
                bestAlong = along + t * seg;
            }
            along += seg;
        }
        return [best, bestAlong, along];
    }
}

// ---------------------------------------------------------------- the hike
class Hike {
    var link;
    var session = null;
    var state = :idle;           // :idle, :recording, :paused, :done
    var discarded = false;       // true when the last hike ended with Discard
    var id = null;
    var trail = null;            // {"id","n","d","r"} or null
    var pts = [];                // current chunk, flat [lat, lon, alt, t, ...]
    var chunks = 0;              // chunks already stored
    var total = 0;               // points recorded
    var marks = [];              // flat [t, lat, lon, ...]
    var startTime = 0;
    var lastLat = null;
    var lastLon = null;
    var lastInfo = null;
    var gpsOk = false;
    var gpsMode = "";
    var quality = 0;             // Position.QUALITY_* of the latest fix
    var fixes = 0;               // location callbacks received (diagnostics)
    var lastFixAt = 0;
    var offRoute = false;
    var offWarned = false;
    var routeLeft = null;
    var liveFrom = 0;            // index of the first point not yet streamed live
    var liveBuf = [];            // recent points (flat) for live streaming
    var track = [];              // decimated flat [lat, lon] for drawing

    function initialize() {
        link = new PhoneLink(self);
    }

    function trailRoute() {
        if (trail == null) { return null; }
        var r = trail.get("r");
        return (r != null && r.size() >= 4) ? r : null;
    }

    // Poll the watch directly if location callbacks stall (called every second by the screens).
    function pollGps() {
        if (System.getTimer() - lastFixAt < 3000) { return; }
        var info = Position.getInfo();
        if (info != null && info.position != null && info.accuracy != null && info.accuracy >= Position.QUALITY_POOR) {
            onPosition(info);
        }
    }

    function onPosition(info) {
        if (info == null || info.position == null) { return; }
        lastInfo = info;
        fixes += 1;
        lastFixAt = System.getTimer();
        quality = info.accuracy != null ? info.accuracy : 0;
        // POOR is a real (2-D or weak) fix; good enough to start and record
        gpsOk = quality >= Position.QUALITY_POOR;
        var ll = info.position.toDegrees();
        var lat = ll[0].toFloat();
        var lon = ll[1].toFloat();
        var route = trailRoute();
        if (route != null && gpsOk) {
            var rr = Geo.toRoute(lat, lon, route);
            routeLeft = rr[2] - rr[1];
            if (routeLeft < 0) { routeLeft = 0; }
            var wasOff = offRoute;
            offRoute = rr[0] > OFF_ROUTE_M;
            if (offRoute && !wasOff && !offWarned && state == :recording) {
                vibrate(700);
                offWarned = true;
            }
            if (!offRoute) { offWarned = false; }
        }
        if ((state == :idle || state == :done) && gpsOk) { TrailMenu.onFix(lat, lon); }
        if (state != :recording || !gpsOk) {
            WatchUi.requestUpdate();
            return;
        }
        if (lastLat != null && Geo.dist(lastLat, lastLon, lat, lon) < MIN_STEP_M) {
            return;
        }
        lastLat = lat;
        lastLon = lon;
        var alt = info.altitude != null ? info.altitude.toFloat() : -9999.0;
        var t = Time.now().value();
        pts.add(lat); pts.add(lon); pts.add(alt); pts.add(t);
        liveBuf.add(lat); liveBuf.add(lon); liveBuf.add(alt); liveBuf.add(t);
        total += 1;
        if (total % 2 == 1 || track.size() < (isMono() ? 150 : 400)) { track.add(lat); track.add(lon); }
        if (track.size() > (isMono() ? 600 : 1600)) { decimateTrack(); }
        if (pts.size() >= CHUNK * 4) { storeChunk(); }
        if (liveBuf.size() >= 4 * 15) { flushLive(); }
        WatchUi.requestUpdate();
    }

    function decimateTrack() {
        var out = [];
        for (var i = 0; i < track.size() / 2; i += 2) {
            out.add(track[2 * i]); out.add(track[2 * i + 1]);
        }
        track = out;
    }

    function flushLive() {
        if (liveBuf.size() == 0 || id == null) { return; }
        var first = total - liveBuf.size() / 4;
        link.queue({"t" => "live", "id" => id, "i" => first, "p" => liveBuf, "tr" => trailId()});
        liveBuf = [];
    }

    function trailId() {
        var t = trail != null ? trail.get("id") : null;
        return t != null ? t : "";
    }

    function start() {
        if (state != :idle) { return; }
        var name = trail != null ? trail.get("n") : "Hike";
        session = ActivityRecording.createSession({
            :name => name.length() > 15 ? name.substring(0, 15) : name,
            :sport => Activity.SPORT_HIKING,
            :subSport => Activity.SUB_SPORT_GENERIC
        });
        session.start();
        startTime = Time.now().value();
        id = "w" + startTime.toString();
        state = :recording;
        pts = []; chunks = 0; total = 0; marks = []; track = []; liveBuf = [];
        lastLat = null; lastLon = null;
        var meta = {"id" => id, "start" => startTime, "tr" => trailId(), "name" => name};
        Application.Storage.setValue("cur", meta);
        link.queue({"t" => "state", "id" => id, "state" => "recording", "start" => startTime, "tr" => trailId()});
        vibrate(300);
    }

    function pause() {
        if (state == :recording && session != null) {
            session.stop();
            state = :paused;
            link.queue({"t" => "state", "id" => id, "state" => "paused"});
        }
    }

    function resume() {
        if (state == :paused && session != null) {
            session.start();
            state = :recording;
            link.queue({"t" => "state", "id" => id, "state" => "recording"});
        }
    }

    function mark() {
        if (state != :recording || lastLat == null) { return; }
        marks.add(Time.now().value()); marks.add(lastLat); marks.add(lastLon);
        if (session != null) { session.addLap(); }
        link.queue({"t" => "mark", "id" => id, "m" => [marks[marks.size() - 3], lastLat, lastLon]});
        vibrate(150);
    }

    // Save (or discard) the activity; the track stays queued for the phone either way if saved.
    function finish(save) {
        if (session == null) { return; }
        var info = Activity.getActivityInfo();
        if (session.isRecording()) { session.stop(); }
        discarded = !save;
        link.dropLive();
        link.queue({"t" => "state", "id" => id, "state" => save ? "saved" : "discarded"});
        if (save) {
            session.save();
            storeChunk();
            var meta = {
                "id" => id, "tr" => trailId(), "name" => trail != null ? trail.get("n") : "Hike",
                "start" => startTime, "end" => Time.now().value(), "npts" => total, "chunks" => chunks,
                "dist" => info != null && info.elapsedDistance != null ? info.elapsedDistance : 0,
                "timer" => info != null && info.timerTime != null ? info.timerTime : 0,
                "asc" => info != null && info.totalAscent != null ? info.totalAscent : -1,
                "desc" => info != null && info.totalDescent != null ? info.totalDescent : -1,
                "hr" => info != null && info.averageHeartRate != null ? info.averageHeartRate : -1,
                "marks" => marks
            };
            Application.Storage.setValue("m_" + id, meta);
            var pending = Application.Storage.getValue("pending");
            if (pending == null) { pending = []; }
            pending.add(id);
            Application.Storage.setValue("pending", pending);
            link.sendPending();
        } else {
            session.discard();
            for (var k = 0; k < chunks; k++) { Application.Storage.deleteValue("p_" + id + "_" + k); }
        }
        Application.Storage.deleteValue("cur");
        session = null;
        state = :done;
        vibrate(400);
    }

    function storeChunk() {
        if (pts.size() == 0 || id == null) { return; }
        Application.Storage.setValue("p_" + id + "_" + chunks, pts);
        chunks += 1;
        pts = [];
    }

    function saveProgress() {
        // called when the app closes mid-hike (e.g. watch reboot); keeps what we have
        if (state == :recording || state == :paused) { finish(true); }
    }

    function vibrate(ms) {
        if (Attention has :vibrate) {
            Attention.vibrate([new Attention.VibeProfile(75, ms)]);
        }
    }
}

// ---------------------------------------------------------------- phone link
class TxListener extends Communications.ConnectionListener {
    var cb;
    function initialize(c) {
        ConnectionListener.initialize();
        cb = c;
    }
    function onComplete() { cb.invoke(true); }
    function onError() { cb.invoke(false); }
}

class PhoneLink {
    var hike;
    var out = [];        // messages waiting to go
    var busy = false;
    var sentAt = 0;      // System.getTimer() when the current message went out
    var retryAt = 0;     // after a failed send, wait until then
    var backoff = 1000;
    var timer = null;
    var lastHello = 0;
    var lastAck = null;  // id of the last hike the phone confirmed

    function initialize(h) {
        hike = h;
    }

    function phoneConnected() {
        return System.getDeviceSettings().phoneConnected;
    }

    function queue(msg) {
        if (out.size() > maxQueue()) { trimLive(); }  // live data is best-effort; track data is never dropped
        out.add(msg);
        pump();
    }

    // small watches (Instinct) hold far fewer queued messages
    function maxQueue() { return isMono() ? 40 : 400; }

    // drop the oldest live messages when the queue gets long
    function trimLive() {
        var keep = [];
        var drop = out.size() - maxQueue() * 3 / 4;
        for (var i = 0; i < out.size(); i++) {
            var m = out[i];
            if (drop > 0 && i > 0 && m.get("t").equals("live")) { drop -= 1; } else { keep.add(m); }
        }
        out = keep;
    }

    // hike over: live updates no longer matter, get the track moving
    function dropLive() {
        var keep = [];
        for (var i = 0; i < out.size(); i++) {
            if (i == 0 && busy) { keep.add(out[i]); continue; }  // in flight
            var t = out[i].get("t");
            if (!t.equals("live") && !t.equals("mark")) { keep.add(out[i]); }
        }
        out = keep;
    }

    // remove queued track messages for a hike (before queuing it again)
    function purge(hid) {
        var keep = [];
        for (var i = 0; i < out.size(); i++) {
            var m = out[i];
            if (i == 0 && busy) { keep.add(m); continue; }
            var t = m.get("t");
            var mid = t.equals("done") ? m.get("meta").get("id") : m.get("id");
            if ((t.equals("pts") || t.equals("done") || t.equals("job")) && mid != null && mid.equals(hid)) { continue; }
            keep.add(m);
        }
        out = keep;
    }

    // is this hike's track already queued?
    function queued(hid) {
        for (var i = 0; i < out.size(); i++) {
            var m = out[i];
            var t = m.get("t");
            if (t.equals("done") && m.get("meta").get("id").equals(hid)) { return true; }
            if (t.equals("job") && m.get("id").equals(hid)) { return true; }
        }
        return false;
    }

    // track messages still waiting (for the done screen)
    function trackLeft() {
        var n = 0;
        for (var i = 0; i < out.size(); i++) {
            var t = out[i].get("t");
            if (t.equals("pts") || t.equals("done")) { n += 1; }
            else if (t.equals("job")) { n += (out[i].get("np") - out[i].get("i")) / 25 + 2; }
        }
        return n;
    }

    function pump() {
        if (busy || out.size() == 0) { return; }
        ensureTimer();
        if (!phoneConnected() || System.getTimer() < retryAt) { return; }
        var msg = out[0];
        if (msg.get("t").equals("job")) {
            msg = jobMessage(msg);
            if (msg == null) {
                // whole track sent: finish with the hike's summary
                var meta = Application.Storage.getValue("m_" + out[0].get("id"));
                if (meta == null) { out = out.slice(1, out.size()); pump(); return; }
                out[0] = {"t" => "done", "meta" => meta};
                msg = out[0];
            }
        }
        busy = true;
        sentAt = System.getTimer();
        try {
            Communications.transmit(msg, null, new TxListener(method(:onSent)));
        } catch (ex) {
            busy = false;
            failed();
        }
    }

    // A queued hike track is sent 25 points at a time, read from storage as it goes
    // (keeps memory low: the whole track is never in memory at once).
    function jobMessage(job) {
        var hid = job.get("id");
        var k = job.get("k");
        var s = job.get("s");
        while (k < job.get("n")) {
            var c = Application.Storage.getValue("p_" + hid + "_" + k);
            if (c != null && s < c.size()) {
                var e = s + 100 < c.size() ? s + 100 : c.size();
                job.put("nk", k);
                job.put("ns", e);
                job.put("ni", job.get("i") + (e - s) / 4);
                return {"t" => "pts", "id" => hid, "i" => job.get("i"), "p" => c.slice(s, e)};
            }
            k += 1;
            s = 0;
            job.put("k", k);
            job.put("s", 0);
        }
        return null;
    }

    function onSent(ok) {
        busy = false;
        if (ok) {
            var head = out.size() > 0 ? out[0] : null;
            if (head != null && head.get("t").equals("job")) {
                head.put("k", head.get("nk"));
                head.put("s", head.get("ns"));
                head.put("i", head.get("ni"));
            } else {
                out = out.slice(1, out.size());
            }
            backoff = 1000;
            retryAt = 0;
        } else {
            failed();
        }
        pump();
        WatchUi.requestUpdate();
    }

    function failed() {
        retryAt = System.getTimer() + backoff;
        backoff = backoff * 2;
        if (backoff > 15000) { backoff = 15000; }
    }

    // A 1-second heartbeat while there's anything to send: retries after errors,
    // and recovers if a send never reports back (phone dropped mid-message).
    function ensureTimer() {
        if (timer == null) {
            timer = new Timer.Timer();
            timer.start(method(:onTick), 1000, true);
        }
    }

    function onTick() {
        if (busy && System.getTimer() - sentAt > 20000) {
            busy = false;
            failed();
        }
        if (out.size() == 0 && !busy) {
            timer.stop();
            timer = null;
            return;
        }
        pump();
    }

    function sendHello() {
        lastHello = Time.now().value();
        var p = Application.Storage.getValue("pending");
        queue({"t" => "hello", "v" => 1, "pending" => p != null ? p : [], "mem" => System.getSystemStats().totalMemory});
        // don't wait to be asked: start sending anything saved earlier
        if (p != null && p.size() > 0) { sendPending(); }
    }

    // Send every saved-but-unconfirmed hike (whole track) to the phone.
    function sendPending() {
        var pending = Application.Storage.getValue("pending");
        if (pending == null) { return; }
        for (var i = 0; i < pending.size(); i++) {
            var hid = pending[i];
            var meta = Application.Storage.getValue("m_" + hid);
            if (meta == null || queued(hid)) { continue; }  // already on its way
            purge(hid);
            out.add({"t" => "job", "id" => hid, "k" => 0, "s" => 0, "i" => 0, "n" => meta.get("chunks"), "np" => meta.get("npts")});
        }
        pump();
    }

    function onMessage(data) {
        if (!(data instanceof Lang.Dictionary)) { return; }
        var t = data.get("t");
        if (t.equals("trails")) {
            var list = data.get("list");
            if (list != null) { Application.Storage.setValue("trails", list); }
            var hk = getHike();
            if (hk.state == :idle || hk.state == :done) { TrailMenu.refresh(); }
            WatchUi.requestUpdate();
        } else if (t.equals("sync")) {
            sendPending();
        } else if (t.equals("ack")) {
            forget(data.get("id"));
            lastAck = data.get("id");
            WatchUi.requestUpdate();
        }
        pump();
    }

    // Phone confirmed it has the whole hike: free the watch storage.
    function forget(hid) {
        var meta = Application.Storage.getValue("m_" + hid);
        if (meta != null) {
            for (var k = 0; k < meta.get("chunks"); k++) { Application.Storage.deleteValue("p_" + hid + "_" + k); }
        }
        Application.Storage.deleteValue("m_" + hid);
        var pending = Application.Storage.getValue("pending");
        if (pending != null) {
            pending.remove(hid);
            Application.Storage.setValue("pending", pending);
        }
    }
}
