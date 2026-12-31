import { Pal } from "./ClockFrequencyHz";

// NB: The one place a pitch becomes a value for a SID oscillator's 16-bit frequency register, shared
// by MidiInterpreter (notes and pitch bends) and the grammar's FrequencyEventsFactory so the two can
// never disagree. Imports nothing but the clock constants - the grammar must not pull in the emulator.
// Mirrors the functions of the same names in sidi-vst's MidiInterpreter.cpp.

export const maxFrequencyRegister = 0xFFFF;

// NB: The nearest value the register can hold. Out of range clamps instead of throwing: a pitch the
// chip can't reach (anything above ~3848Hz at the PAL clock, MIDI note 107 and up) is an ordinary
// thing to be asked for, by a note as much as by a factory.
export function clampFrequencyRegister(registerValue: number): number
{
    if (Number.isNaN(registerValue))
        return 0;

    return Math.max(0, Math.min(maxFrequencyRegister, Math.round(registerValue)));
}

// NB: The register value closest to hz. The register counts in steps of clock / 2^24 Hz (~0.0587Hz
// at the PAL clock), so the same value is a different pitch on a chip clocked differently. hz is
// used as given, fractions and all - only the result is rounded.
export function getFrequencyRegisterFromHz(hz: number, clockFrequencyHz: number = Pal): number
{
    return clampFrequencyRegister((hz * 16777216) / clockFrequencyHz);
}

// NB: pitch is a MIDI note number in equal temperament at A4 (69) = 440Hz, and may be fractional -
// 60.5 is a quarter tone above middle C.
export function getFrequencyRegisterFromMidiPitch(pitch: number, clockFrequencyHz: number = Pal): number
{
    return getFrequencyRegisterFromHz(440 * Math.pow(2, (pitch - 69) / 12), clockFrequencyHz);
}
