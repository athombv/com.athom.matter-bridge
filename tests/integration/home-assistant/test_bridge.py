"""Commission a packaged bridge using stock HA on the disposable SHS network."""

import asyncio
import json
import sys
import tempfile
from pathlib import Path

from chip.clusters import Objects as clusters
from entities import compare_states, service_cases
from homeassistant import bootstrap
from homeassistant.components.matter.helpers import get_matter
from homeassistant.const import __version__
from homeassistant.helpers import device_registry, entity_registry
from homeassistant.runner import RuntimeConfig


async def until(check, timeout=30):
    async with asyncio.timeout(timeout):
        while not check():
            await asyncio.sleep(0.2)


async def connect(port):
    async with asyncio.timeout(60):
        while True:
            try:
                return await asyncio.open_connection("127.0.0.1", port, limit=2_000_000)
            except ConnectionRefusedError:
                await asyncio.sleep(0.5)


def resolve_paths(node, cases):
    parents = {}
    for ep in node.endpoints.values():
        basic = ep.get_cluster(clusters.BridgedDeviceBasicInformation)
        if basic:
            parents[basic.serialNumber] = ep
    assert len(parents) == len(cases)
    for case in cases:
        parent = parents[case["serial"]]
        endpoints = {}
        for number in parent.get_cluster(clusters.Descriptor).partsList:
            desc = node.endpoints[number].get_cluster(clusters.Descriptor)
            label = next(
                tag.label for tag in desc.tagList if isinstance(tag.label, str) and tag.label
            )
            assert label not in endpoints, (case["id"], label)
            endpoints[label] = number
        assert endpoints.keys() == case["endpoints"].keys(), (case["id"], endpoints)
        case["endpoints"] = endpoints
        for item in case["attributes"] + case["writes"]:
            label, tail = item["path"].split("/", 1)
            item["path"] = f"{endpoints[label]}/{tail}"


def entities(hass, cases):
    keys = {c["serial"]: c["id"] for c in cases}
    matched = {
        device.id: keys[device.serial_number]
        for device in device_registry.async_get(hass).devices
        if device.serial_number in keys
    }
    rows = {key: [] for key in matched.values()}
    for entity in entity_registry.async_get(hass).entities.values():
        if entity.device_id in matched and not entity.disabled_by:
            rows[matched[entity.device_id]].append(entity.entity_id)
    return rows


def states(hass, rows):
    result = {}
    for key, ids in rows.items():
        result[key] = {}
        for eid in ids:
            state = hass.states.get(eid)
            result[key][eid] = {
                "state": state.state if state else None,
                "class": state.attributes.get("device_class") if state else None,
            }
    return result


def check_precision(cases, snapshot, phase):
    # Check SHS rounding independently before using the rounded source as the wire expectation.
    for case in cases:
        for attr in case["attributes"]:
            cap = attr["capability"]
            base = cap.split(".")[0]
            value = snapshot[case["id"]][cap]
            if phase == "initial":
                if base == "measure_temperature" and attr["source"] == 20.25:
                    assert value == 20.3
                    attr.update(source=value, initial=2030)
                if base == "measure_voltage" and attr["source"] == 230.125:
                    assert value == 230.13
                    attr.update(source=value, initial=230130)
            elif base in ("measure_voltage", "measure_current") and attr["input"] == 1.234:
                assert value == 1.23
                attr.update(input=value, expected=1230)


def actual(node, a):
    ep, cluster, attr = map(int, a["path"].split("/"))
    if ep not in node.endpoints or not node.endpoints[ep].has_attribute(cluster, attr):
        return "absent"
    value = node.get_attribute_value(ep, cluster, attr)
    if value is None or str(value) == "Null":
        return None
    if a["name"] == "operationalStatus":
        return {
            "global": int(value) & 3,
            "lift": (int(value) >> 2) & 3,
            "tilt": (int(value) >> 4) & 3,
        }
    if a["name"] == "occupancy":
        return {"occupied": bool(int(value) & 1)}
    if a["name"].startswith("cumulativeEnergy"):
        return {"energy": int(value.energy)}
    if isinstance(value, (int, float, str)):
        return value
    return str(value)[:100]


async def reports(client, node_id, cases, phase):
    checks = [
        (c, a)
        for c in cases
        for a in c["attributes"]
        if phase == "initial" or (a["name"] == "onOff") == (phase == "power")
    ]
    target = "initial" if phase == "initial" else "expected"
    for _ in range(24):
        node = client.get_node(node_id)
        missing = []
        for c, a in checks:
            observed = actual(node, a)

            if observed != a[target]:
                missing.append((c["id"], a["name"], a[target], observed))

        if not missing:
            break
        await asyncio.sleep(0.5)

    print(
        "Matter reports",
        phase,
        len(checks) - len(missing),
        "of",
        len(checks),
        "unmatched",
        missing[:5],
    )

    assert not missing, missing


async def send(client, node_id, c, op):
    if "attribute" in op:
        await client.write_attribute(node_id, op["path"], op["value"])
        return

    name = op["name"]
    command = getattr(getattr(clusters, op["cluster"]).Commands, name[0].upper() + name[1:])
    fields = {key: 0 if value == {} else value for key, value in op["fields"].items()}
    kwargs = {}
    if op["cluster"] == "DoorLock":
        kwargs["timed_request_timeout_ms"] = 3000
    await client.send_device_command(
        node_id, c["endpoints"][op["endpoint"]], command(**fields), **kwargs
    )


async def reverse(client, node_id, cases, exchange):
    # Exercise one operation per fixture at a time, then inspect the driver's
    # full write list. A dictionary comparison alone hides duplicate writes.
    operations = {c["id"]: c["commands"] + c["writes"] for c in cases}
    count = 0
    for index in range(max(map(len, operations.values()))):
        wave = [(c, operations[c["id"]][index]) for c in cases if index < len(operations[c["id"]])]
        prep = {c["id"]: op["prep"] for c, op in wave}
        assert not await exchange({"updates": prep})
        await asyncio.sleep(1.4)
        assert not await exchange({"observe": list(prep)}), "Homey reports caused driver writes"

        for case, op in wave:
            await asyncio.wait_for(send(client, node_id, case, op), 12)

        await asyncio.sleep(1.3)
        seen = await exchange({"observe": list(prep)})
        for case, op in wave:
            key = case["id"]
            writes = seen.get(key, [])
            assert dict(writes) == op["writes"] and len(writes) == len(op["writes"]), (
                key,
                op,
                writes,
            )
            count += 1
        print("Verified controller operations", count)
    return count


async def check_service(hass, exchange, key, eid, domain, action):
    service, params, expected, after = action
    await asyncio.wait_for(
        hass.services.async_call(
            domain, service, {"entity_id": eid, **params}, blocking=True
        ),
        12,
    )
    await until(lambda: hass.states.get(eid).state == after)
    if service == "set_temperature":
        await until(
            lambda: hass.states.get(eid).attributes.get("temperature") == 22
        )
    if service == "set_cover_position":
        await until(
            lambda: hass.states.get(eid).attributes.get("current_position") == params["position"]
        )
    await asyncio.sleep(0.2)
    observed = await exchange({"observe": [key]})
    writes = observed.get(key, [])
    assert dict(writes) == expected and len(writes) == len(expected), (
        key,
        service,
        expected,
        writes,
    )


async def services(hass, cases, exchange):
    rows = entities(hass, cases)
    assert not await exchange({"observe": list(rows)})
    checked = []
    for case in cases:
        key = case["id"]
        # Climate and switch share an air conditioner. Check climate before powering it off.
        for eid in sorted(rows[key]):
            state = hass.states.get(eid)
            domain = eid.split(".")[0]
            if not state:
                continue
            for action in service_cases(case, domain, state.state):
                await check_service(hass, exchange, key, eid, domain, action)
                name = f"{key}.{domain}"
                if key == "dual-curtain":
                    name += f".{action[0]}"
                checked.append(name)
    assert not await exchange({"observe": list(rows)})
    return checked


async def single_entity(hass, case, domain):
    def matching():
        ids = entities(hass, [case]).get(case["id"], [])
        return [eid for eid in ids if eid.startswith(f"{domain}.")]

    await until(matching)
    [entity] = matching()
    return entity


async def check_virtual_socket(hass, exchange):
    socket = await exchange({"createVirtualSocket": True})
    switch = await single_entity(hass, socket, "switch")
    await until(lambda: hass.states.get(switch) and hass.states.get(switch).state == "off")
    for state in ("on", "off"):
        await hass.services.async_call(
            "switch", f"turn_{state}", {"entity_id": switch}, blocking=True
        )
        await until(lambda state=state: hass.states.get(switch).state == state)
    print("Verified a new Homey virtual socket before any Homey commands")


async def check_light_group(hass, exchange):
    members = ["light-dimmable", "light-color", "light-temperature", "light-extended-color"]
    initial = {key: {"onoff": True, "dim": 0.5} for key in members}
    assert not await exchange({"updates": initial})
    group = await exchange({"createLightGroup": members})
    light = await single_entity(hass, group, "light")
    await until(lambda: hass.states.get(light) and hass.states.get(light).state == "on")
    assert hass.states.get(light).attributes["supported_color_modes"] == ["brightness"]
    assert not await exchange({"observe": members}), "Sharing a group operated its bulbs"

    await hass.services.async_call("light", "turn_off", {"entity_id": light}, blocking=True)
    await until(lambda: hass.states.get(light).state == "off")
    assert await exchange({"observe": members}) == {key: [["onoff", False]] for key in members}

    await hass.services.async_call(
        "light", "turn_on", {"entity_id": light, "brightness": 191}, blocking=True
    )
    await until(lambda: hass.states.get(light).state == "on")
    snapshot = await exchange({"snapshot": True})
    for key in members:
        assert snapshot[key]["onoff"] is True
        assert abs(snapshot[key]["dim"] - 0.75) < 0.01

    await exchange({"updates": {key: {"onoff": False} for key in members}})
    await until(lambda: hass.states.get(light).state == "off")
    print("Verified one Homey group, four bulbs, on/off, dimming and member reports")


async def check_resharing(hass, cases, exchange):
    registry = entity_registry.async_get(hass)
    light = next(c for c in cases if c["id"] == "light-onoff")
    socket = next(c for c in cases if c["id"] == "socket")
    original = await single_entity(hass, light, "light")
    switch = await single_entity(hass, socket, "switch")
    custom = "light.reading_lamp"
    registry.async_update_entity(original, new_entity_id=custom)
    await until(lambda: hass.states.get(custom))
    before = [registry.async_get(eid) for eid in (custom, switch)]

    # Keep the original targets even if HA assigns a different ID on rediscovery.
    targets = [
        ("custom_entity", light, "light", {"entity_id": custom}),
        ("default_entity", socket, "switch", {"entity_id": switch}),
        ("device", light, "light", {"device_id": before[0].device_id}),
    ]
    automations = [
        {
            "alias": f"Original {name}",
            "triggers": [],
            "actions": [{"action": f"{domain}.turn_on", "target": target}],
        }
        for name, _, domain, target in targets
    ]
    automations.append({
        "alias": "Reading lamp turned on",
        "triggers": [{"trigger": "state", "entity_id": custom, "from": "off", "to": "on"}],
        "actions": [{"event": "reading_lamp_detected"}],
    })
    config = Path(hass.config.path("automations.yaml"))
    await hass.async_add_executor_job(config.write_text, json.dumps(automations))
    await hass.services.async_call("automation", "reload", blocking=True)
    assert len(hass.states.async_entity_ids("automation")) == len(automations)

    async def exercise_targets():
        results = {}
        for name, case, domain, _ in targets:
            key = case["id"]
            assert not await exchange({"updates": {key: {"onoff": False}}})
            eid = await single_entity(hass, case, domain)
            await until(lambda: hass.states.get(eid) and hass.states.get(eid).state == "off")
            await hass.services.async_call(
                "automation", "trigger", {"entity_id": f"automation.original_{name}"}, blocking=True
            )
            # HA can accept a service call even when the target no longer exists.
            commands = await exchange({"observe": [key]})
            results[name] = commands == {key: [["onoff", True]]}
            if results[name]:
                await until(lambda: hass.states.get(eid).state == "on")

        # Test a state trigger independently of actions that target the light.
        assert not await exchange({"updates": {light["id"]: {"onoff": False}}})
        current = await single_entity(hass, light, "light")
        await until(lambda: hass.states.get(current).state == "off")
        await hass.async_block_till_done()
        detected = asyncio.Event()

        async def record_trigger(event):
            detected.set()

        cancel = hass.bus.async_listen("reading_lamp_detected", record_trigger)
        try:
            assert not await exchange({"updates": {light["id"]: {"onoff": True}}})
            await until(lambda: hass.states.get(current).state == "on")
            await hass.async_block_till_done()
            results["state_trigger"] = detected.is_set()
        finally:
            cancel()
        return results

    initial = await exercise_targets()
    assert all(initial.values()), initial
    for case in (light, socket):
        await exchange({"share": {"id": case["id"], "enabled": False}})
    await until(lambda: not entities(hass, [light, socket]))
    await check_virtual_socket(hass, exchange)
    await exchange({"restart": True})
    for case in (light, socket):
        await exchange({"share": {"id": case["id"], "enabled": True}})

    await until(lambda: len(entities(hass, [light, socket])) == 2, 100)
    restored = [
        await single_entity(hass, light, "light"),
        await single_entity(hass, socket, "switch"),
    ]
    after = [registry.async_get(eid) for eid in restored]
    identities = {
        field: [getattr(old, field) == getattr(new, field) for old, new in zip(before, after)]
        for field in ("unique_id", "entity_id", "device_id", "id")
    }
    actions = await exercise_targets()
    print("Registry identity after re-sharing", identities)
    print("Original automations after re-sharing", actions)
    assert all(all(matches) for matches in identities.values()), identities
    assert actions == initial, actions
    return {"identities": identities, "automations": actions}


async def exercise(hass, client, node_id, cases, exchange):
    node = client.get_node(node_id)
    assert node.device_info.productName == "Homey Matter Bridge"
    resolve_paths(node, cases)
    check_precision(cases, await exchange({"snapshot": True}), "initial")
    await reports(client, node_id, cases, "initial")
    await until(lambda: len(entities(hass, cases)) == len(cases))
    rows = entities(hass, cases)
    initial = states(hass, rows)

    # Trigger and clear the leak while the battery alarm is unknown.
    key = "water-with-battery-alarm"
    [leak] = [eid for eid in rows[key] if initial[key][eid]["class"] == "moisture"]
    assert initial[key][leak]["state"] == "off"
    for wet, expected in [(True, "on"), (False, "off")]:
        assert not await exchange({"updates": {key: {"alarm_water": wet}}})
        await until(lambda expected=expected: hass.states.get(leak).state == expected)
        snapshot = await exchange({"snapshot": True})
        assert snapshot[key]["alarm_battery"] is None

    snapshots = {}
    # Switch power separately so turning off a device cannot mask another state change.
    for phase in ("update", "power"):
        changes = {
            c["id"]: {
                a["capability"]: a["input"]
                for a in c["attributes"]
                if (a["name"] == "onOff") == (phase == "power")
            }
            for c in cases
        }
        assert not await exchange({"updates": changes})
        await asyncio.sleep(0.8)
        check_precision(cases, await exchange({"snapshot": True}), phase)
        await reports(client, node_id, cases, phase)
        await asyncio.sleep(3)
        snapshots[phase] = states(hass, rows)
    assert not await exchange({"observe": list(rows)})
    pairs, skipped = compare_states(cases, initial, snapshots["update"], snapshots["power"])
    print("Verified HA state pairs", pairs, "missing at discovery", skipped)
    operations = await reverse(client, node_id, cases, exchange)
    controls = await services(hass, cases, exchange)
    await check_light_group(hass, exchange)
    await check_virtual_socket(hass, exchange)
    assert get_matter(hass).matter_client is client, "Adding devices reloaded the Matter integration"
    required = {c["id"] for c in cases if c["commands"] or c["writes"]}
    tested = {name.split(".")[0] for name in controls}
    assert required - tested <= set(skipped), required - tested
    assert (
        len(controls) >= 38
        and "airconditioning.switch" in controls
        and "airconditioning.climate" in controls
    )
    return {
        "homeAssistant": __version__,
        "devices": len(rows),
        "statePairs": pairs,
        "missingAtDiscovery": skipped,
        "attributes": sum(len(c["attributes"]) for c in cases),
        "controllerOperations": operations,
        "additionalDevices": ["light-group", "virtual-socket"],
        "services": controls,
    }


async def commission(hass, exchange):
    flow = await hass.config_entries.flow.async_init("matter", context={"source": "user"})
    result = await hass.config_entries.flow.async_configure(
        flow["flow_id"], {"url": "ws://127.0.0.1:15584/ws"}
    )
    assert result["type"] == "create_entry", result.get("errors")
    await hass.async_block_till_done()
    client = get_matter(hass).matter_client
    assert not client.get_nodes()
    start = await exchange({"start": True})
    cases = start["cases"]
    assert len(cases) >= 83
    # Match the BADRING capability values reported in #20 at discovery.
    assert not await exchange({"updates": {"water-with-battery-alarm": {"alarm_battery": None}}})
    print("Commissioning", len(cases), "fixtures on SHS", start["version"])
    data = await asyncio.wait_for(
        client.commission_with_code(start["code"], network_only=True), 200
    )
    try:
        await asyncio.sleep(4)
        if sys.argv[1] == "home-assistant-reshare":
            await until(lambda: len(entities(hass, cases)) == len(cases))
            comparison = await check_resharing(hass, cases, exchange)
            assert get_matter(hass).matter_client is client, "Re-sharing reloaded Matter"
            return {"homeAssistant": __version__, "resharing": comparison}
        return await exercise(hass, client, data.node_id, cases, exchange)
    finally:
        await client.remove_node(data.node_id)
        await until(lambda: not client.get_nodes(), 60)
        print("Temporary controller unpaired")
        # Stop the listener before the shared HTTP session is closed by HA shutdown.
        assert await hass.config_entries.async_unload(result["result"].entry_id)


async def run(root):
    if not __debug__:
        raise RuntimeError("The bridge checks require Python assertions")
    reader, writer = await connect(15932)

    async def exchange(request):
        writer.write((json.dumps(request) + "\n").encode())
        await writer.drain()
        return json.loads(await asyncio.wait_for(reader.readline(), 60))

    _, probe = await connect(15584)
    probe.close()
    await probe.wait_closed()
    hass = await bootstrap.async_setup_hass(
        RuntimeConfig(config_dir=str(root), skip_pip=True, log_no_color=True)
    )
    assert hass
    try:
        await hass.async_start()
        result = await commission(hass, exchange)
        return result
    finally:
        await hass.async_stop()
        writer.close()
        await writer.wait_closed()


with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    (root / "automations.yaml").write_text("[]")
    (root / "configuration.yaml").write_text("""homeassistant:
  name: Test
  latitude: 0
  longitude: 0
  elevation: 0
  time_zone: UTC
  unit_system: metric
  country: NL
automation: !include automations.yaml
http:
  server_host: 127.0.0.1
  server_port: 18934
""")
    summary = asyncio.run(run(root))
    Path("/results/home-assistant.json").write_text(json.dumps(summary, indent=2))
