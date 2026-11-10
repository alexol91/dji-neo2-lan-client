# Results and limits

The following results summarize development reports from October 2026.
Original captures and photographs remain private. These summaries are not
publicly replayable hardware evidence and do not confer an OpenDeviceDB
hardware verification badge.

| Trial | Documented result | Scope |
| --- | --- | --- |
| Vertical cycle, 18 October | One TAKEOFF and one LAND, ACK delays of 57.795 ms and 45.838 ms; maximum relative FC altitude about 0.6 m; landed and stopped propellers confirmed by the operator | Short vertical cycle; full control and link-loss protections not validated |
| Yaw, 18 October | Final successful attempt measured 360.8° followed by LAND and normal descent confirmation | FC telemetry angle, without independent optical angle calibration; earlier attempts failed |
| Two-height acquisition, 19 October | Two turns measured 360.4° and 360.8° around FC height levels of 1 m and 1.50 m; landed and stopped propellers confirmed | Experimental vertical/yaw profile; no general horizontal flight validation |
| Proximity analysis | Recorded `24/08` messages contain 360 horizontal values and two up/down values | Physical units and sentinel meanings remain unresolved |
| Horizontal translation, 10 November | Indoor, without GPS: amplitudes 150 and 250 produced no visible motion and 400 about 1–2 cm. At 600 for 0.8 s, the operator observed forward about 8 cm, backward several cm, right a few cm and left 5–10 cm; FC velocity telemetry moved in the commanded direction | Operator estimates, not measured distances; one short step per direction |
| Live proximity, 10 November | `24/08` messages are received only while flying and are shown live around the aircraft | Raw units; orientation and scale not calibrated |
| Link loss in flight, 10 November | The session ended during a flight; a new service connection reached the aircraft, LAND was acknowledged and landing was confirmed | One occurrence, recovered by restarting the service |
| Refused landing, 10 November | Two acknowledged LAND requests put the aircraft into auto-landing mode, but it hovered and rose from 1.2 to 1.6 m. A service restart to add FORCE_LANDING (`0x1F`) lost the link: the old process held it and a new Bluetooth connection timed out. The aircraft later landed through its low-battery protection | FORCE_LANDING is implemented but untested in flight. Takeover of a retained link after a restart and Bluetooth retries are tested only in simulation |

A flight on 17 October ended through the aircraft's low-battery protection
after an acknowledged LAND did not produce the expected landing. Later
corrections and successful trials do not establish general failsafe behavior.

Firmware `01.00.0500` was recorded in the development status report. Its
association with each retained trial must be established before claiming a
version-specific public hardware replay. The original client was tested with
DJI Fly 1.19.0 as an analysis reference; vendor software is not included.

Video decoding, image lineage and reconstruction experiments also include
offline replays and synthetic checks. They must not be treated as new flights,
physical calibration or continuous real-time mapping. See the independent
[3D engine documentation](https://github.com/smichea/spatial-capture-3d).

The proposed OpenDeviceDB status is `partial-protocol`. Complete flight
control, independent physical calibration, full room coverage and dependable
continuous mapping remain unqualified.

## Public snapshot checks

Release validation is recorded in `RELEASE-VALIDATION.md` alongside this file.
It distinguishes installation and offline tests from the historical hardware
results above. No aircraft is operated during publication.
