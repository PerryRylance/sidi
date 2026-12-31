# sidi
A MIDI interface for the MOS Technology 6581/8580 SID chip by Bob Yannes, used to drive a [reSID emulator](https://github.com/libsidplayfp/resid). This project includes a VST for use in your favourite DAW, and a web interface for driving a SID emulator in a browser environment using MIDI data.

The intention behind this is to give users a popular standard through which to interact with the chip, and to give them more control over the chip than convential tracker software typically allows, especially in enviroments that can be configured with a very high PPQN.

## Usage

### Quick start
- Download the VST build from [releases](https://github.com/PerryRylance/sidi/releases) and install.
- Add the VST to a track in your DAW.
- Send MIDI CC 81 to channel 1 to select the saw waveform.
- Send a note on event to trigger audio output from the SID.

### Oscillators
The SID chip has three oscillators, this interface exposes them via MIDI channels 1 - 3.

Most MIDI CC messages are channel specific, with some exceptions listed in the controller table.

### Controllers
This table details how MIDI CC messages are mapped to the SID's internal registers. Channel specific CC messages are per-oscillator, "any" channel CC messages affect the entire sound.

Controllers which are `continuous` use the full range of the controlleres parameter value. Controllers which are `toggle` are __off__ when <= 63 and __on__ when >= 64. Controllers which are `trigger` perform an action once received. The value _should_ be zero.

| CC  | Name                             | Function                                                                   | Channel | Mode       |
|-----|----------------------------------|----------------------------------------------------------------------------|---------|------------|
| 6   | Data Entry MSB                   | Sets pitch bend range in semitones (when RPN 0 is selected via CC 100/101) | 1 - 3   | continuous |
| 7   | Main Volume                      | Master volume                                                              | Any     | continuous |
| 20  | Frequency Low                    | Bits 0 - 6 of the oscillator's frequency register (see below)              | 1 - 3   | continuous |
| 21  | Frequency Mid                    | Bits 7 - 13 of the oscillator's frequency register (see below)             | 1 - 3   | continuous |
| 22  | Frequency High                   | Bits 14 - 15 of the oscillator's frequency register, value 0 - 3           | 1 - 3   | continuous |
| 71  | Filter Resonance                 | Filter resonance                                                           | Any     | continuous |
| 74  | Filter Cutoff                    | Filter cutoff frequency                                                    | Any     | continuous |
| 75  | Pulse Width                      | Oscillator pulse width                                                     | 1 - 3   | continuous |
| 76  | Attack                           | Envelope attack                                                            | 1 - 3   | continuous |
| 77  | Decay                            | Envelope decay                                                             | 1 - 3   | continuous |
| 78  | Sustain                          | Envelope sustain                                                           | 1 - 3   | continuous |
| 79  | Release                          | Envelope release                                                           | 1 - 3   | continuous |
| 80  | Triangle                         | Selects the triangle waveform                                              | 1 - 3   | toggle     |
| 81  | Sawtooth                         | Selects the sawtooth waveform                                              | 1 - 3   | toggle     |
| 82  | Pulse                            | Selects the pulse waveform                                                 | 1 - 3   | toggle     |
| 83  | Noise                            | Selects the noise waveform                                                 | 1 - 3   | toggle     |
| 84  | Gate                             | Gate bit (also set automatically by note on/off events)                    | 1 - 3   | toggle     |
| 85  | Sync                             | Oscillator hard sync                                                       | 1 - 3   | toggle     |
| 86  | Ring                             | Ring modulation                                                            | 1 - 3   | toggle     |
| 87  | Test                             | Test bit                                                                   | 1 - 3   | toggle     |
| 88  | Filter Enable                    | Routes the oscillator's output into the filter                             | 1 - 3   | toggle     |
| 89  | Filter Low Pass                  | Enables the filter's low pass mode                                         | Any     | toggle     |
| 90  | Filter Band Pass                 | Enables the filter's band pass mode                                        | Any     | toggle     |
| 91  | Filter High Pass                 | Enables the filter's high pass mode                                        | Any     | toggle     |
| 92  | Oscillator 3 Mute                | Disconnects oscillator 3's output from the mixer                           | Any     | toggle     |
| 93  | ADSR workaround mode             | Enables per-oscillator ADSR workaround (see below)                         | Any     | toggle     |
| 94  | ADSR workaround (per oscillator) | Enables the oscillator ADSR workaround on a specific oscillator            | 1 - 3   | toggle     |
| 100 | RPN LSB                          | Selects an RPN parameter (LSB), used with CC 101 and CC 6                  | 1 - 3   | continuous |
| 101 | RPN MSB                          | Selects an RPN parameter (MSB), used with CC 100 and CC 6                  | 1 - 3   | continuous |
| 121 | Reset                            | Restores the oscillator's registers and envelope to power-on defaults      | 1 - 3   | trigger    |

## Mechanisms
- Sidi automatically sets the oscillator frequency based on MIDI note on event pitches.
- Sidi automatically turns on the `GATE` bit when a MIDI note on message is received.
- Sidi is monophonic, and will track the last note on key per channel, turning of the `GATE` bit when the most recent key pressed is released.

### Direct frequency control
A note and a pitch wheel can only reach some of the frequencies the SID can play. CCs 20, 21 and 22 set an oscillator's 16-bit frequency register to any exact value instead, which is what you want for fine sweeps, vibrato, detuning and tunings other than equal temperament.

The register value is split across the three controllers, since one controller's value only has 7 bits:

| CC | Carries      | From a register value `r` |
|----|--------------|---------------------------|
| 20 | Bits 0 - 6   | `r & 0x7F`                |
| 21 | Bits 7 - 13  | `(r >> 7) & 0x7F`         |
| 22 | Bits 14 - 15 | `(r >> 14) & 0x03`        |

For example the register value `0xABCD` is CC 20 = `0x4D`, CC 21 = `0x57`, CC 22 = `0x02`.

- **Send the three at the same moment**, in any order. The frequency reaches the chip once, whole - never part old value, part new.
- **The frequency played is `r * clock / 16777216` Hz**, so `r = Hz * 16777216 / clock`, rounded. The clock is 985248Hz (PAL) in the plugin and by default in sidi-web. A register value is specific to its clock: the same MIDI played on a chip clocked at 1022727Hz (NTSC) is about 3.8% sharp.
- **It doesn't open the gate**, so a note on is still what starts the envelope. Send the frequency at the same moment as the note on, before or after it, and it's the frequency the note is heard at - the key of the note on is then irrelevant.
- **It holds until a later note on or pitch wheel** on that oscillator, either of which sets the frequency from the key and bend as usual. At the same moment as a direct frequency, the direct frequency wins.
- **A controller you don't send keeps the bits it last had**, so a small step in a sweep is often CC 20 alone. After a note on or pitch wheel, those bits are the bits of the frequency that set.
- CC 22 uses only the two lowest bits of its value. CC 121 (Reset) leaves the frequency as it is.

The highest frequency the register can hold is `65535 * clock / 16777216`, ~3848Hz at the PAL clock. Anything higher plays at that: a direct frequency can't ask for more, and a note that comes to more once bent (key 107 and above, unbent) is clamped to it.

> ⚠️ In a DAW, how faithfully controllers reach the plugin is up to the host. Two frequencies for one oscillator inside the same sample can't be told apart, and a host that thins out or smooths controller data will change what's played.

#### In sidi-web
`@perry-rylance/sidi/grammar` has a factory that makes the three events for you:

```ts
import { File, Track, NoteOnEvent, NoteOffEvent } from "@perry-rylance/midi";
import { FrequencyEventsFactory, SawEvent } from "@perry-rylance/sidi/grammar";

const oscillator = 0;

const midi = new File().tracks([
    new Track().events([
        new SawEvent(0, oscillator, true),
        new NoteOnEvent(0, oscillator, 60, 127),                        // opens the gate, its key isn't heard
        ...FrequencyEventsFactory.createFromHz(oscillator, 261.63),     // closest register value to 261.63Hz
        ...FrequencyEventsFactory.createFromMidiPitch(oscillator, 60.5),// a quarter tone above middle C
        ...FrequencyEventsFactory.create(oscillator, 0x1167),           // the register value itself
        new NoteOffEvent(480, oscillator, 60),
    ]),
]);
```

| Method | Sets the frequency to |
|--------|-----------------------|
| `create(oscillator, registerValue)` | `registerValue`, rounded to the nearest whole number |
| `createFromHz(oscillator, hz, clockFrequencyHz?)` | the register value closest to `hz` |
| `createFromMidiPitch(oscillator, pitch, clockFrequencyHz?)` | the register value closest to MIDI note number `pitch`, where 69 is A4 at 440Hz |

- `hz` and `pitch` can be fractional and aren't rounded - only the register value they come to is. A whole-numbered `pitch` gives exactly the frequency a note on of that key does.
- `clockFrequencyHz` defaults to PAL. Pass the clock of the chip the MIDI will be played on if it's something else (see `ClockFrequencyHz` in `@perry-rylance/sidi`) - the plugin's is always PAL.
- Out of range values are clamped to what the register can hold (0 - 65535), they don't throw. An oscillator that doesn't exist does.
- Each call returns three events with a delta of zero, so they land on the tick of whatever precedes them. To put time before a frequency, set the `delta` of the first: `const events = FrequencyEventsFactory.create(0, 0x1167); events[0].delta = 24;`

The events themselves are exported too, as `FrequencyLowEvent`, `FrequencyMidEvent` and `FrequencyHighEvent`, each taking `(delta, oscillator, value)`.

### ADSR workaround
Since [libresidfp](https://github.com/libsidplayfp/libresidfp) is a faithful reproduction of the SID, it features the infamous [ADSR quirk](https://csdb.dk/forums/?roomid=14&topicid=27340&showallposts=1), which you may experience by re-triggering notes whilst changing the envelope parameters - this sometimes creates a ~30ms delay effect which is especially noticable when trying to leverage a single oscillator for percussive patterns of varying timbre.

Sidi provides CC's 93 and 94 as a workaround. Set CC 93 on (>= 64) to enable the mode globally. You can then toggle the workaround on and off per-oscillator using CC 94.

When enabled (both globally and on a specific oscillator), every note on that oscillator is handled in two steps:

- **40ms before the note**, the oscillator is "hard restarted": its gate is turned off and its envelope set to the fastest rates there are. Whatever the previous note was doing - still held, decaying, or part way through a long release - it's silenced within those 40ms, and the envelope is left ready to respond at once.
- **At the note**, the attack is immediate, whatever the attack you've set: the envelope goes straight to full, is held there for 30ms, and then carries on with your decay, sustain and release.

A note that follows the previous one on the same oscillator by less than 40ms isn't restarted, since that would only cut the previous note off as it began.

> ⚠️ On an oscillator with the workaround on, the last 40ms before each note are silence (or on their way to it). A note that would otherwise ring into the next is cut off 40ms early.

> ⚠️ **In the plugin, everything is played 40ms late while CC 93 is on** - every message, for every oscillator, whether or not that oscillator has the workaround on. The plugin can't see a note coming, so the only way it can act 40ms ahead of one is to hold it back; delaying everything alike keeps the oscillators in time with each other. The plugin does not report this to your DAW as latency. If it matters, compensate for it yourself, e.g. with a track delay of -40ms.
>
> Turning CC 93 off again plays whatever was still being held back all at once. Set it once, ahead of the music, rather than during it.

sidi-web's `Processor` (and so `sidi render`, `renderMidiToPcm` and the worklet) has the whole MIDI file to hand, so it looks ahead instead: notes land exactly where they're written and nothing is delayed.

## Building

### VST
TODO: Instructions on how to do a JUCE build

### Web
`libresidfp-main` is a git submodule, so after cloning run:
```
git submodule update --init
node scripts/setup-libresidfp.js
```
This checks out the pinned libresidfp commit, applies the Emscripten single-threaded filter-init patch (`patches/0001-emscripten-single-threaded-filter-init.patch`), and generates the config headers libresidfp's autotools build would normally produce (`siddefs-fp.h`, `residfp/sidversion.h`).

With an [Emscripten SDK](https://emscripten.org/docs/getting_started/downloads.html) on your `PATH`, build the WASM module from `sidi-web`:
```
npm run build:wasm
```
This compiles `sidi-web/agents/SID_bindings.cpp` against `../libresidfp-main` into `sidi-web/compiled/libresidfp.js`.

TODO: Instructions on how to build JS module for bundling

## Limitations
- MIDI 1.0 CC message parameters are 7 bit numbers, many of the SID chips registers have a higher bit depth than this, and so this interface does not expose the full granularity of the underlying chip. The exception is the frequency register, see [direct frequency control](#direct-frequency-control).
- MIDI 1.0 pitch bend messages are 14 bit numbers (+/- 7 bits) and will also suffer from degraded granularity versus a real C64 setup especially when using a large pitch bend range. [Direct frequency control](#direct-frequency-control) doesn't.
- The frequency register tops out at ~3848Hz at the PAL clock, so MIDI notes of key 107 and above all play at that frequency.

## Planning
Future versions will:

- Add a sustain pedal to allow the pitch to change whilst keeping within a single envelope.
- Add a reset oscillator CC so that all CR's can be reset.
- Support MIDI 2.0 in order to expose the full granularity of the SID's internal registers.
- Add a "free frequency" mode that will disregard MIDI note on events.

## References
- [SID reference](https://www.oxyron.de/html/registers_sid.html)
- [MIDI CC list](https://anotherproducer.com/online-tools-for-musicians/midi-cc-list/)

TODO: Add sensible defaults to sidi-web
