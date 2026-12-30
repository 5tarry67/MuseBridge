"""Check BLE peripheral advertising via BlueZ without pairing or using a Muse token."""
import argparse
from pathlib import Path
import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib


def parse_args():
    parser = argparse.ArgumentParser(
        description="Verify BlueZ BLE peripheral advertising support before Muse Gadget pairing."
    )
    parser.add_argument(
        "--hci",
        default=None,
        help="Optional Bluetooth controller name (e.g. hci0). Defaults to the sole controller.",
    )
    parser.add_argument(
        "--usb-id",
        default=None,
        help="Optional USB vendor:product guard (e.g. 8087:0033) to ensure the expected adapter is used.",
    )
    return parser.parse_args()


def main():
    args = parse_args()
    DBusGMainLoop(set_as_default=True)
    bus = dbus.SystemBus()
    props = "org.freedesktop.DBus.Properties"
    advert = "org.bluez.LEAdvertisement1"
    manager = "org.bluez.LEAdvertisingManager1"
    adapter = "org.bluez.Adapter1"

    class TestAd(dbus.service.Object):
        @dbus.service.method(props, in_signature="s", out_signature="a{sv}")
        def GetAll(self, interface):
            if interface != advert:
                raise dbus.exceptions.DBusException("unexpected interface")
            return {"Type": dbus.String("peripheral"), "LocalName": dbus.String("BLE-Test")}

        @dbus.service.method(advert, in_signature="", out_signature="")
        def Release(self):
            pass

    if args.hci:
        controller = Path("/sys/class/bluetooth") / args.hci
        if not controller.exists():
            raise SystemExit(f"Bluetooth controller not found: {args.hci}")
    else:
        controllers = sorted(Path("/sys/class/bluetooth").glob("hci[0-9]*"))
        if len(controllers) != 1:
            raise SystemExit(
                f"Expected exactly one Bluetooth controller (found {len(controllers)}); pass --hci explicitly"
            )
        controller = controllers[0]

    if args.usb_id:
        expected = [part.strip().lower() for part in args.usb_id.split(":", 1)]
        if len(expected) != 2:
            raise SystemExit("--usb-id must be formatted as VENDOR:PRODUCT (e.g. 8087:0033)")
        usb = next((p for p in controller.resolve().parents if (p / "idVendor").exists()), None)
        if usb is None:
            raise SystemExit("Controller is not a USB Bluetooth adapter")
        actual = [(usb / key).read_text().strip().lower() for key in ("idVendor", "idProduct")]
        if actual != expected:
            raise SystemExit(f"Adapter mismatch: expected {args.usb_id}, found {actual[0]}:{actual[1]}")

    obj = bus.get_object("org.bluez", "/org/bluez/" + controller.name)
    settings = dbus.Interface(obj, props)
    roles = list(map(str, settings.Get(adapter, "Roles")))
    print("Controller:", controller.name, "Roles:", roles, flush=True)
    if "peripheral" not in roles:
        raise SystemExit("Peripheral role unavailable")

    original = {k: settings.Get(adapter, k) for k in ("Powered", "Pairable")}
    path = "/org/musebridge/ble_preflight"
    ad = TestAd(bus, path)
    mgr = dbus.Interface(obj, manager)
    loop = GLib.MainLoop()
    result = []

    def ready():
        result.append(True)
        GLib.timeout_add(2000, loop.quit)

    def failed(error):
        print(error.get_dbus_name(), flush=True)
        loop.quit()

    try:
        settings.Set(adapter, "Pairable", dbus.Boolean(False))
        settings.Set(adapter, "Powered", dbus.Boolean(True))
        print("Supported instances:", int(settings.Get(manager, "SupportedInstances")), flush=True)
        if int(settings.Get(manager, "ActiveInstances")) != 0:
            raise SystemExit("Adapter is already advertising")
        mgr.RegisterAdvertisement(path, {}, reply_handler=ready, error_handler=failed, timeout=6)
        GLib.timeout_add(9000, loop.quit)
        loop.run()
        if not result or int(settings.Get(manager, "ActiveInstances")) < 1:
            raise SystemExit("No active advertisement")
        print("PASS: BlueZ accepted the test advertisement for 2 seconds", flush=True)
    finally:
        try:
            if result:
                mgr.UnregisterAdvertisement(path, timeout=3)
        finally:
            ad.remove_from_connection()
            for key in ("Pairable", "Powered"):
                settings.Set(adapter, key, original[key])


if __name__ == "__main__":
    main()
