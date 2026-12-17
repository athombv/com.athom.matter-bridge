"""Expected Home Assistant states and commands for the bridge fixtures."""

import math

sensors = {
    "measure_temperature": "temperature",
    "measure_humidity": "humidity",
    "measure_co": "carbon_monoxide",
    "measure_co2": "carbon_dioxide",
    "measure_pm1": "pm1",
    "measure_pm10": "pm10",
    "measure_pm25": "pm25",
    "measure_luminance": "illuminance",
    "measure_power": "power",
    "measure_battery": "battery",
    "meter_power": "energy",
    "measure_voltage": "voltage",
    "measure_current": "current",
}
alarms = {
    "alarm_contact": "door",
    "alarm_motion": "occupancy",
    "alarm_occupancy": "occupancy",
    "alarm_water": "moisture",
    "alarm_battery": "battery",
    "alarm_smoke": "smoke",
}


def expectations(case):
    key = case["id"]
    seen = set()
    for a in case["attributes"]:
        cap = a["capability"]
        if cap in seen:
            continue
        seen.add(cap)
        base = cap.split(".")[0]
        start, end = a["source"], a["input"]
        if base == "onoff":
            domain = "switch"
            if "light" in key:
                domain = "light"
            if "fan" in key:
                domain = "fan"
            yield domain, None, "on" if start else "off", "on" if end else "off"
        elif base == "locked":

            def lock(state):
                if state is None:
                    return "unknown"
                return "locked" if state else "unlocked"

            yield "lock", None, lock(start), lock(end)
        # A moving curtain has one cover entity. Its position is checked via the slider.
        elif base == "windowcoverings_set" and key != "dual-curtain":
            yield "cover", None, "open", "closed"
        elif base == "windowcoverings_state":
            yield "cover", None, "opening", "closing"
        elif base == "thermostat_mode":
            yield "climate", None, start, "heat_cool" if end == "auto" else end
        elif base == "target_temperature" and not any(
            attr["name"] == "systemMode" for attr in case["attributes"]
        ):
            yield "climate", None, "heat", "heat"
        elif base in sensors:
            if key == "airconditioning" and base == "measure_temperature":
                continue
            if base == "measure_battery":
                start, end = int(start), int(end)
            yield "sensor", sensors[base], start, end
        elif base in alarms:
            yield "binary_sensor", alarms[base], "on" if start else "off", "on" if end else "off"


def matches(actual, expected):
    if actual == expected:
        return True
    if isinstance(expected, (float, int)) and actual is not None:
        try:
            return math.isclose(float(actual), expected, abs_tol=1e-5)
        except ValueError:
            return False
    return False


def compare_states(cases, initial, updates, power):
    checked = 0
    missing = []
    for case in cases:
        key = case["id"]
        changed = False
        used = set()
        for domain, kind, start, end in expectations(case):
            # HA requires a non-null LockState at discovery. Only absence is
            # allowed here. A lock reporting a made-up value must still fail.
            candidates = [eid for eid in initial[key] if eid.startswith(domain + ".")]
            if key == "lock-null" and domain == "lock" and not candidates:
                missing.append(key)
                continue
            after = power if domain in ("switch", "light", "fan") else updates
            for eid in candidates:
                before = initial[key][eid]
                if eid in used or (kind and before["class"] != kind):
                    continue
                new = after[key][eid]
                if matches(before["state"], start) and matches(new["state"], end):
                    used.add(eid)
                    checked += 1
                    changed |= before["state"] != new["state"]
                    break
            else:
                raise AssertionError((key, domain, kind, start, end, initial[key], after[key]))
        assert changed or key in missing, f"No primary HA state change for {key}"
    return checked, missing


def service_cases(case, domain, state):
    if case["id"] == "dual-curtain" and domain == "cover":
        yield "close_cover", {}, {"windowcoverings_state": "down"}, "closing"
        yield "open_cover", {}, {"windowcoverings_state": "up"}, "opening"
        yield "stop_cover", {}, {"windowcoverings_state": "idle"}, "open"
        yield "set_cover_position", {"position": 25}, {"windowcoverings_set": 0.25}, "open"
        return

    action = service_case(case, domain, state)
    if action:
        yield action


def service_case(case, domain, state):
    """Choose one native service and its independent Homey and HA expectations."""
    key = case["id"]
    suffix = ".secondary" if key.startswith("sub-") else ""
    if domain in ("light", "switch", "fan"):
        turn_on = state != "on"
        writes = {"onoff" + suffix: turn_on}
        if domain == "fan" and turn_on:
            writes["fan_speed" + suffix] = 0.5
        return ("turn_on" if turn_on else "turn_off", {}, writes, "on" if turn_on else "off")
    if domain == "lock":
        lock = state != "locked"
        return (
            "lock" if lock else "unlock",
            {},
            {"locked" + suffix: lock},
            "locked" if lock else "unlocked",
        )
    if domain == "cover":
        if any(a["name"].startswith("currentPosition") for a in case["attributes"]):
            return "open_cover", {}, {"windowcoverings_set" + suffix: 1}, "open"
        return "open_cover", {}, {"windowcoverings_state" + suffix: "up"}, "opening"
    if domain == "climate":
        if state in ("heat_cool", "auto"):
            return (
                "set_hvac_mode",
                {"hvac_mode": "heat"},
                {"thermostat_mode" + suffix: "heat"},
                "heat",
            )
        target = (
            "target_temperature.cool"
            if key.endswith("cool-separate")
            else "target_temperature" + suffix
        )
        return "set_temperature", {"temperature": 22}, {target: 22}, state
    return None
