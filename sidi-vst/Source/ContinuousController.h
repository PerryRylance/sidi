#pragma once

// Mirrors sidi-web/src/ContinuousController.ts - the MIDI CC assignment
// contract shared between sidi-web and sidi-vst.
namespace ContinuousController
{
    // Direct control of an oscillator's 16-bit frequency register, split across three controllers
    // as a 7-bit value can't carry it: bits 0-6, bits 7-13 and (in the two lowest bits of the
    // value) bits 14-15. Each is sent at most once to set a frequency and they can arrive in any
    // order, which matters here: VST3 has no MIDI controllers, a host hands them over as
    // parameter changes, and JUCE turns those back into controller messages one parameter at a
    // time - so the controllers of one sample arrive grouped by number, not in the order they
    // were sent. See MidiInterpreter::processController and flush.
    constexpr int FrequencyLow = 20;
    constexpr int FrequencyMid = 21;
    constexpr int FrequencyHigh = 22;

    constexpr int PulseWidth = 75;

    constexpr int Attack = 76;
    constexpr int Decay = 77;
    constexpr int Sustain = 78;
    constexpr int Release = 79;

    constexpr int Tri = 80;
    constexpr int Saw = 81;
    constexpr int Pulse = 82;
    constexpr int Noise = 83;

    constexpr int Gate = 84;
    constexpr int Sync = 85;
    constexpr int Ring = 86;
    constexpr int Test = 87;

    constexpr int FilterCutoff = 74;
    constexpr int FilterResonance = 71;
    constexpr int FilterEnable = 88;

    constexpr int FilterLowPass = 89;
    constexpr int FilterBandPass = 90;
    constexpr int FilterHighPass = 91;

    constexpr int Oscillator3Mute = 92;

    // Engine-level "ADSR bug" workaround (see MidiInterpreter's beginHardRestart
    // and ADSR priming/hold logic): AdsrWorkaroundGlobal, on any channel, arms
    // the plugin-wide delay (see AdsrWorkaroundEngine) that makes room to hard
    // restart a voice ahead of a note; AdsrWorkaroundChannel then opts a
    // specific oscillator in/out of actually being restarted, primed and held.
    // Global must be armed for the per-channel switch to have any effect.
    constexpr int AdsrWorkaroundGlobal = 93;
    constexpr int AdsrWorkaroundChannel = 94;

    constexpr int MainVolume = 7;

    // Standard MIDI "Reset All Controllers". Restores one oscillator to its power-on defaults, see
    // MidiInterpreter::resetOscillator. The spec says the value should be zero, we act on it regardless.
    constexpr int Reset = 121;

    // Standard MIDI RPN / Data Entry controller numbers, not SID-specific.
    constexpr int RpnMsb = 101;
    constexpr int RpnLsb = 100;
    constexpr int DataEntryMsb = 6;
}
