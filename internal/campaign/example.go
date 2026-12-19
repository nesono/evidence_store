package campaign

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"strings"
)

// commonInstructions opens every example procedure. Real procedures are rarely
// one paragraph: preparation, safety and reference material make them long, and
// the example is long too so that campaign UX is tried against a realistic
// length. The level-3 sections fold behind their headings in the runner.
const commonInstructions = `## Before you start

1. Confirm that the simulator workstation is on the bench network and that the product build shown on its start screen is the one this execution names.
2. Reset the simulator to its default scene. A scene left over from an earlier case changes lighting, traffic and target placement.
3. Check that the recording drive has at least 10 GB free. A recording that stops part way through cannot be used as evidence.
4. Clear the event log so that it holds only this case's events.
5. Make sure the observation point in the setup picture is unobstructed and that the display is readable from it.
6. Note anything unusual about the setup in the test log before you begin, not afterwards.

## Safety and reset

- Keep the emergency stop within reach for the whole case, even in the simulator: the same rig drives the hardware-in-the-loop bench.
- If the simulator freezes, do not restart it mid-case. Stop, record what happened, and file the attempt as ERROR.
- After the case, return the simulator to its default scene and stop any recording that is still running.

### Simulator reference

The simulator runs at a fixed 50 Hz. Speeds are commanded in km/h and reported in km/h with one decimal. Distances are measured along the lane centre line from the marker to the vehicle's front axle. Timestamps in the event log are in UTC.

Presets used by these cases:

- **empty**: dry asphalt, friction 0.9, vehicle without payload.
- **loaded**: dry asphalt, friction 0.9, 400 kg payload at the rear axle.
- **day**: sun at 45°, no glare.
- **dusk**: sun at 5°, low contrast.

### Recording and evidence

Recordings are written as one file per case. Export the recording, attach a representative screenshot to the test log, and link the exported file in an evidence field when the case asks for one. A screenshot without the build visible is weaker evidence than one with it.

### When a result is unclear

If a measurement lands exactly on a limit, repeat the case once and record both readings in the test log. If the two disagree, record the worse one and say so. Do not round a reading towards the limit.

## This case

`

// ExamplePackage expands two small product-side matrices into concrete cases.
// The runtime receives ordinary scenarios: every combination has a stable ref,
// fixed parameters, its own answers and independent attempts/results.
func ExamplePackage(product ProductRevision, title ...string) (map[string][]byte, error) {
	if err := product.Validate(); err != nil {
		return nil, err
	}
	files := map[string][]byte{}
	manifest := Manifest{FormatVersion: 3, Campaign: CampaignInfo{ID: "vehicle-feature-tour", Name: "Vehicle feature tour"}, Source: PackageSource{Repository: product.Repository}, Product: &product}
	if len(title) > 0 {
		manifest.Campaign.Name = title[0]
	}
	add := func(key, title, evidenceType, group, instructions string, parameters map[string]any) error {
		ref := "feature-tour/" + key
		base := "scenarios/" + key + "/"
		scenario := Scenario{Title: title, ProcedureRef: ref, Description: "procedure.md", Parameters: parameters,
			Defaults: Defaults{EvidenceType: evidenceType, Tags: []string{"feature-tour", group}, Metadata: map[string]any{"test_environment": "simulator", "scenario_family": group}},
			Assets:   []string{"setup.png"}, Traceability: []TraceLink{{Kind: "logical_scenario", ID: group, Repository: product.Repository, Path: "docs/testing-campaign.md#" + group}}}
		encoded, err := json.MarshalIndent(scenario, "", "  ")
		if err != nil {
			return err
		}
		files[base+"scenario.yaml"] = append(encoded, '\n') // JSON is a strict YAML subset.
		files[base+"procedure.md"] = []byte("# " + title + "\n\n![Simulator setup](setup.png)\n\n" + commonInstructions + strings.ReplaceAll(instructions, "~~~", "```") + "\n")
		manifest.Scenarios = append(manifest.Scenarios, ScenarioEntry{ProcedureRef: ref, Path: base + "scenario.yaml"})
		return nil
	}
	if err := add("readiness", "01 · Simulator readiness and build check", "manual_test", "readiness", `Open the product simulator and record its displayed build. Confirm that it matches the execution's deployed revision. The diagram represents the vehicle, target and observation point used by the following cases.

~~~test-field
id: displayed_build
label: Displayed product build
type: text
required: true
~~~

~~~test-field
id: operator
label: Operator initials
type: text
required: true
~~~

~~~test-field
id: configuration
label: Simulator configuration
type: choice
options: [baseline, instrumented]
default: baseline
required: true
~~~

~~~test-check
id: build_matches
label: Displayed build matches the selected product revision
behavior: expect
~~~

~~~test-check
id: telemetry_ready
label: Telemetry and recording are ready
behavior: expect
~~~`, nil); err != nil {
		return nil, err
	}
	if err := add("operator-demo", "02 · Demonstrate operator display and recording", "demonstration", "operator-demo", `Demonstrate idle → active → paused → idle in the simulator. Start and stop a recording. Attach a screenshot in the test log and optionally link the exported recording below. Each check is independent of the overall demonstration verdict.

~~~test-check
id: state_transitions
label: Display follows all four state transitions
behavior: expect
~~~

~~~test-check
id: recording_playback
label: Exported recording plays back the demonstrated sequence
behavior: expect
~~~

~~~test-field
id: recording_link
label: Recording or external evidence links
type: evidence
~~~

~~~test-field
id: observations
label: Demonstration observations
type: text
multiline: true
~~~`, nil); err != nil {
		return nil, err
	}
	if err := add("sensor-recovery", "03 · Sensor dropout and recovery", "manual_test", "sensor-recovery", `In the simulator, inject a two-second sensor dropout. Observe the degraded-state indicator, restore the sensor and measure recovery time. If the setup cannot inject a dropout, use NOT_EXECUTED with a reason and explain a SKIPPED overall result.

~~~test-check
id: degraded_state
label: Dropout produces a visible degraded-state indication
behavior: expect
~~~

~~~test-field
id: recovery_seconds
label: Measured recovery time (target at most 3 seconds)
type: measurement
unit: s
required: true
~~~

~~~test-check
id: recovered
label: Normal operation returns within 3 seconds
behavior: expect
~~~`, map[string]any{"dropout_seconds": 2, "max_recovery_seconds": 3}); err != nil {
		return nil, err
	}
	for _, speed := range []int{5, 10, 15} {
		for _, load := range []string{"empty", "loaded"} {
			limit := float64(speed) * 0.4
			if load == "loaded" {
				limit += 1
			}
			key := fmt.Sprintf("stopping-%02d-%s", speed, load)
			instructions := fmt.Sprintf(`Select the simulator preset **%s** and command **%d km/h**. Trigger a controlled stop at the marker. Measure distance from the marker to the final position. This case's acceptance limit is **%.1f m**. Record actual speed and distance, then explicitly assess the checks; measurements are not automatically graded.

~~~test-field
id: actual_speed
label: Actual speed before stopping
type: measurement
unit: km/h
required: true
~~~

~~~test-field
id: stopping_distance
label: Measured stopping distance
type: measurement
unit: m
required: true
~~~

~~~test-check
id: stable_stop
label: Stop remains stable with no simulated lane departure
behavior: expect
~~~

~~~test-check
id: within_distance
label: Stopping distance is within %.1f m
behavior: expect
~~~`, load, speed, limit, limit)
			if err := add(key, fmt.Sprintf("Stopping sweep · %d km/h · %s", speed, load), "manual_test", "stopping-sweep", instructions,
				map[string]any{"speed_kph": speed, "load": load, "max_stopping_distance_m": limit}); err != nil {
				return nil, err
			}
		}
	}
	for _, lighting := range []string{"day", "dusk"} {
		for _, target := range []string{"pedestrian", "cone", "vehicle"} {
			instructions := fmt.Sprintf(`Load the simulator's **%s** scene with a **%s** target at **20 m**. Run ten detection frames and record the number detected plus the median latency. The target is at least **9/10 frames** and at most **150 ms**. Attach a representative screenshot to the test log.

~~~test-field
id: detected_frames
label: Detected frames out of ten
type: measurement
unit: frames
required: true
~~~

~~~test-field
id: median_latency
label: Median detection latency
type: measurement
unit: ms
required: true
~~~

~~~test-field
id: classification
label: Observed classification
type: choice
options: [pedestrian, cone, vehicle, unknown]
required: true
~~~

~~~test-check
id: detection_rate
label: Target detected in at least nine of ten frames
behavior: expect
~~~

~~~test-check
id: latency_budget
label: Median latency is at most 150 ms and classification matches the target
behavior: expect
~~~`, lighting, target)
			if err := add("detection-"+lighting+"-"+target, "Detection sweep · "+lighting+" · "+target, "manual_test", "detection-sweep", instructions,
				map[string]any{"lighting": lighting, "target": target, "range_m": 20, "frames": 10, "min_detected_frames": 9, "max_latency_ms": 150}); err != nil {
				return nil, err
			}
		}
	}
	// A real packaged PNG tests asset retention and offline image hydration.
	img := image.NewRGBA(image.Rect(0, 0, 480, 180))
	for y := 0; y < 180; y++ {
		for x := 0; x < 480; x++ {
			c := color.RGBA{235, 240, 245, 255}
			if y > 60 && y < 120 {
				c = color.RGBA{85, 95, 105, 255}
			}
			if y > 85 && y < 95 && x%50 < 30 {
				c = color.RGBA{255, 255, 255, 255}
			}
			if x > 40 && x < 110 && y > 70 && y < 110 {
				c = color.RGBA{30, 110, 200, 255}
			}
			if x > 350 && x < 370 && y > 65 && y < 115 {
				c = color.RGBA{240, 130, 30, 255}
			}
			img.SetRGBA(x, y, c)
		}
	}
	var picture bytes.Buffer
	if err := png.Encode(&picture, img); err != nil {
		return nil, err
	}
	for _, entry := range manifest.Scenarios {
		files[strings.TrimSuffix(entry.Path, "scenario.yaml")+"setup.png"] = picture.Bytes()
	}
	encoded, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return nil, err
	}
	files["manifest.yaml"] = append(encoded, '\n')
	return files, nil
}
