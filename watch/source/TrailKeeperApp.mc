// TrailKeeper for Garmin: record hikes on the watch and hand them to the TrailKeeper phone app.
using Toybox.Application;
using Toybox.Communications;
using Toybox.Position;
using Toybox.Sensor;
using Toybox.WatchUi;

class TrailKeeperApp extends Application.AppBase {
    var hike;

    function initialize() {
        AppBase.initialize();
        hike = new Hike();
    }

    function onStart(state) {
        Communications.registerForPhoneAppMessages(method(:onPhoneMessage));
        startGps();
        // heart rate before a hike starts (the Instinct shows it in its round window)
        try { Sensor.setEnabledSensors([Sensor.SENSOR_HEARTRATE]); } catch (ex) { }
        hike.link.sendHello();
    }

    // Use the watch's best satellite mode (SatIQ / multi-band / all systems), as Garmin recommends;
    // the plain LOCATION_CONTINUOUS call uses GPS satellites only.
    function startGps() {
        var options = {:acquisitionType => Position.LOCATION_CONTINUOUS};
        var mode = "GPS";
        if (Position has :hasConfigurationSupport) {
            if ((Position has :CONFIGURATION_SAT_IQ) && Position.hasConfigurationSupport(Position.CONFIGURATION_SAT_IQ)) {
                options[:configuration] = Position.CONFIGURATION_SAT_IQ;
                mode = "SatIQ";
            } else if ((Position has :CONFIGURATION_GPS_GLONASS_GALILEO_BEIDOU_L1_L5) && Position.hasConfigurationSupport(Position.CONFIGURATION_GPS_GLONASS_GALILEO_BEIDOU_L1_L5)) {
                options[:configuration] = Position.CONFIGURATION_GPS_GLONASS_GALILEO_BEIDOU_L1_L5;
                mode = "All+L5";
            } else if ((Position has :CONFIGURATION_GPS_GLONASS_GALILEO_BEIDOU_L1) && Position.hasConfigurationSupport(Position.CONFIGURATION_GPS_GLONASS_GALILEO_BEIDOU_L1)) {
                options[:configuration] = Position.CONFIGURATION_GPS_GLONASS_GALILEO_BEIDOU_L1;
                mode = "All";
            }
        }
        try {
            Position.enableLocationEvents(options, method(:onPosition));
        } catch (ex) {
            mode = "GPS*";
            Position.enableLocationEvents(Position.LOCATION_CONTINUOUS, method(:onPosition));
        }
        hike.gpsMode = mode;
    }

    function onStop(state) {
        Position.enableLocationEvents(Position.LOCATION_DISABLE, method(:onPosition));
        hike.saveProgress();
    }

    function onPosition(info) {
        hike.onPosition(info);
    }

    function onPhoneMessage(msg) {
        hike.link.onMessage(msg.data);
    }

    function getInitialView() {
        return TrailMenu.build();
    }
}

function getHike() {
    return Application.getApp().hike;
}
