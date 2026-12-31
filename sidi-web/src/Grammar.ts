import { ControllerEvent, ControllerType, Event } from "@perry-rylance/midi";
import { Pal } from "./ClockFrequencyHz";
import { clampFrequencyRegister, getFrequencyRegisterFromHz, getFrequencyRegisterFromMidiPitch } from "./Frequency";

export type MidiEventGenerator = (...args: any[]) => Event[];

const globalEventsChannel = 0;

abstract class OscillatorControllerEvent<C extends ControllerType, V extends number = number> extends ControllerEvent<C, V>
{
    protected assertValidChannel(channel: number): void
    {
        this.assertUnsignedAndBelow(channel, 3);
    }
}

abstract class ToggleControllerEvent<C extends ControllerType> extends ControllerEvent<C>
{
    enabled(enable: boolean = true): this
    {
        this.value = enable ? 0x7f : 0;
        return this;
    }
}

abstract class OscillatorToggleControllerEvent<C extends ControllerType> extends OscillatorControllerEvent<C>
{
    enabled(enable: boolean = true): this
    {
        this.value = enable ? 0x7f : 0;
        return this;
    }
}

export class FilterResonanceEvent extends ControllerEvent<71>
{
    constructor(delta?: number, value: number = 0)
    {
        super(delta, globalEventsChannel, 71, value);
    }
}

export class FilterCutoffEvent extends ControllerEvent<74>
{
    constructor(delta?: number, value: number = 0)
    {
        super(delta, globalEventsChannel, 74, value);
    }
}

export class PulseWidthEvent extends OscillatorControllerEvent<75>
{
    constructor(delta?: number, oscillator: number = 0, value: number = 0)
    {
        super(delta, oscillator, 75, value);
    }
}

export class AttackEvent extends OscillatorControllerEvent<76>
{
    constructor(delta?: number, oscillator: number = 0, value: number = 0)
    {
        super(delta, oscillator, 76, value);
    }
}

export class DecayEvent extends OscillatorControllerEvent<77>
{
    constructor(delta?: number, oscillator: number = 0, value: number = 0)
    {
        super(delta, oscillator, 77, value);
    }
}

export class SustainEvent extends OscillatorControllerEvent<78>
{
    constructor(delta?: number, oscillator: number = 0, value: number = 0)
    {
        super(delta, oscillator, 78, value);
    }
}

export class ReleaseEvent extends OscillatorControllerEvent<79>
{
    constructor(delta?: number, oscillator: number = 0, value: number = 0)
    {
        super(delta, oscillator, 79, value);
    }
}

export class TriangleEvent extends OscillatorToggleControllerEvent<80>
{
    constructor(delta?: number, oscillator: number = 0, enable: boolean = false)
    {
        super(delta, oscillator, 80);
        this.enabled(enable);
    }
}

export class SawEvent extends OscillatorToggleControllerEvent<81>
{
    constructor(delta?: number, oscillator: number = 0, enable: boolean = false)
    {
        super(delta, oscillator, 81);
        this.enabled(enable);
    }
}

export class PulseEvent extends OscillatorToggleControllerEvent<82>
{
    constructor(delta?: number, oscillator: number = 0, enable: boolean = false)
    {
        super(delta, oscillator, 82);
        this.enabled(enable);
    }
}

export class NoiseEvent extends OscillatorToggleControllerEvent<83>
{
    constructor(delta?: number, oscillator: number = 0, enable: boolean = false)
    {
        super(delta, oscillator, 83);
        this.enabled(enable);
    }
}

export class GateEvent extends OscillatorToggleControllerEvent<84>
{
    constructor(delta?: number, oscillator: number = 0, enable: boolean = false)
    {
        super(delta, oscillator, 84);
        this.enabled(enable);
    }
}

export class SyncEvent extends OscillatorToggleControllerEvent<85>
{
    constructor(delta?: number, oscillator: number = 0, enable: boolean = false)
    {
        super(delta, oscillator, 85);
        this.enabled(enable);
    }
}

export class RingEvent extends OscillatorToggleControllerEvent<86>
{
    constructor(delta?: number, oscillator: number = 0, enable: boolean = false)
    {
        super(delta, oscillator, 86);
        this.enabled(enable);
    }
}

export class TestEvent extends OscillatorToggleControllerEvent<87>
{
    constructor(delta?: number, oscillator: number = 0, enable: boolean = false)
    {
        super(delta, oscillator, 87);
        this.enabled(enable);
    }
}

export class FilterEnableEvent extends OscillatorToggleControllerEvent<88>
{
    constructor(delta?: number, oscillator: number = 0, enable: boolean = false)
    {
        super(delta, oscillator, 88);
        this.enabled(enable);
    }
}

export class FilterLowPassEvent extends ToggleControllerEvent<89>
{
    constructor(delta?: number, enable: boolean = false)
    {
        super(delta, globalEventsChannel, 89);
        this.enabled(enable);
    }
}

export class FilterBandPassEvent extends ToggleControllerEvent<90>
{
    constructor(delta?: number, enable: boolean = false)
    {
        super(delta, globalEventsChannel, 90);
        this.enabled(enable);
    }
}

export class FilterHighPassEvent extends ToggleControllerEvent<91>
{
    constructor(delta?: number, enable: boolean = false)
    {
        super(delta, globalEventsChannel, 91);
        this.enabled(enable);
    }
}

export class Oscillator3MuteEvent extends ToggleControllerEvent<92>
{
    constructor(delta?: number, enable: boolean = false)
    {
        super(delta, globalEventsChannel, 92);
        this.enabled(enable);
    }
}

export class AdsrWorkaroundGlobalEvent extends ToggleControllerEvent<93>
{
    constructor(delta?: number, enable: boolean = false)
    {
        super(delta, globalEventsChannel, 93);
        this.enabled(enable);
    }
}

export class AdsrWorkaroundChannelEvent extends OscillatorToggleControllerEvent<94>
{
    constructor(delta?: number, oscillator: number = 0, enable: boolean = false)
    {
        super(delta, oscillator, 94);
        this.enabled(enable);
    }
}

export class MainVolumeEvent extends ControllerEvent<7>
{
    constructor(delta?: number, value: number = 0)
    {
        super(delta, globalEventsChannel, 7, value);
    }
}

// NB: Standard MIDI "Reset All Controllers" (CC 121), per-oscillator here. The spec says the value
// should be zero; the interpreter ignores it.
export class ResetEvent extends OscillatorControllerEvent<121>
{
    constructor(delta?: number, oscillator: number = 0)
    {
        super(delta, oscillator, 121, 0);
    }
}

// NB: Bits 0-6 of an oscillator's 16-bit frequency register. One of three events that set it
// directly - see FrequencyEventsFactory, which is the easy way to make all three.
export class FrequencyLowEvent extends OscillatorControllerEvent<20>
{
    constructor(delta?: number, oscillator: number = 0, value: number = 0)
    {
        super(delta, oscillator, 20, value);
    }
}

// NB: Bits 7-13 of an oscillator's 16-bit frequency register.
export class FrequencyMidEvent extends OscillatorControllerEvent<21>
{
    constructor(delta?: number, oscillator: number = 0, value: number = 0)
    {
        super(delta, oscillator, 21, value);
    }
}

// NB: Bits 14-15 of an oscillator's 16-bit frequency register, so a value of 0 to 3.
export class FrequencyHighEvent extends OscillatorControllerEvent<22>
{
    constructor(delta?: number, oscillator: number = 0, value: number = 0)
    {
        super(delta, oscillator, 22, value);
    }
}

export type FrequencyEvents = readonly [FrequencyLowEvent, FrequencyMidEvent, FrequencyHighEvent];

// NB: Sets an oscillator's frequency register to an exact value, with none of the granularity of a
// note and a pitch wheel. All three events have a delta of zero and belong on the same tick, in any
// order, and anywhere among that tick's other events: the frequency reaches the chip once, whole,
// and takes precedence over a note on or pitch wheel in the same tick. It then holds until a later
// note on or pitch wheel on that oscillator sets the frequency again.
//
// Out of range values clamp to what the register can hold (0-65535), as a note too high for the
// chip does. An oscillator that doesn't exist throws, as everywhere else in the grammar.
export class FrequencyEventsFactory
{
    // NB: registerValue is rounded to the nearest whole number. The frequency it gives is
    // registerValue * clock / 2^24 Hz, so depends on the clock of the chip playing it.
    static create(oscillator: number, registerValue: number): FrequencyEvents
    {
        const clamped = clampFrequencyRegister(registerValue);

        return [
            new FrequencyLowEvent(0, oscillator, clamped & 0x7F),
            new FrequencyMidEvent(0, oscillator, (clamped >> 7) & 0x7F),
            new FrequencyHighEvent(0, oscillator, (clamped >> 14) & 0x03),
        ];
    }

    // NB: The closest frequency the register can give to hz, which may be fractional. Only right
    // for a chip clocked at clockFrequencyHz (see ClockFrequencyHz) - the value is worked out here,
    // not by the chip that plays it.
    static createFromHz(oscillator: number, hz: number, clockFrequencyHz: number = Pal): FrequencyEvents
    {
        return FrequencyEventsFactory.create(oscillator, getFrequencyRegisterFromHz(hz, clockFrequencyHz));
    }

    // NB: As createFromHz, for a MIDI note number, which may be fractional (60.5 is a quarter tone
    // above middle C). A whole number gives exactly the frequency a note on of that key does.
    static createFromMidiPitch(oscillator: number, pitch: number, clockFrequencyHz: number = Pal): FrequencyEvents
    {
        return FrequencyEventsFactory.create(oscillator, getFrequencyRegisterFromMidiPitch(pitch, clockFrequencyHz));
    }
}
