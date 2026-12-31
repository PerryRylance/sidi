const ContinuousController = {
    // Direct control of an oscillator's 16-bit frequency register, split across three controllers
    // as a 7-bit value can't carry it: bits 0-6, bits 7-13 and (in the two lowest bits of the
    // value) bits 14-15. Each is sent at most once to set a frequency and they can arrive in any
    // order, which matters: a VST3 host hands over the controllers of one moment grouped by
    // number, not in the order they were sent. See MidiInterpreter.processController and flush.
    // Mirrors sidi-vst's ContinuousController.h.
    FrequencyLow: 20,
    FrequencyMid: 21,
    FrequencyHigh: 22,

    PulseWidth: 75,

    Attack: 76,
    Decay: 77,
    Sustain: 78,
    Release: 79,

    Tri: 80,
    Saw: 81,
    Pulse: 82,
    Noise: 83,

    Gate: 84,
    Sync: 85,
    Ring: 86,
    Test: 87,

    FilterCutoff: 74,
    FilterResonance: 71,
    FilterEnable: 88,

    FilterLowPass: 89,
    FilterBandPass: 90,
    FilterHighPass: 91,

    Oscillator3Mute: 92,

    // Engine-level "ADSR bug" workaround (see MidiInterpreter's beginHardRestart and ADSR
    // priming/hold logic, and Processor's scheduling of both): AdsrWorkaroundGlobal arms the
    // workaround on any channel; AdsrWorkaroundChannel then opts a specific oscillator in/out of
    // actually using it. Global must be armed for the per-channel switch to have any effect.
    // Mirrors sidi-vst's ContinuousController.h.
    AdsrWorkaroundGlobal: 93,
    AdsrWorkaroundChannel: 94,

    MainVolume: 7,

    // Standard MIDI "Reset All Controllers". Restores one oscillator to its power-on defaults, see
    // MidiInterpreter.resetOscillator. The spec says the value should be zero, we act on it regardless.
    Reset: 121,
} as const;

export default ContinuousController;

export type ContinuousControllerValue = typeof ContinuousController[keyof typeof ContinuousController];
