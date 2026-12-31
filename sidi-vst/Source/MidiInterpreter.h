#pragma once

#include "ISidChip.h"
#include <juce_audio_basics/juce_audio_basics.h>
#include <array>
#include <atomic>
#include <cstdint>

/**
    Translates MIDI events into SID register writes on the ISidChip it's
    given. Mirrors sidi-web/src/Driver.ts's single `interpret(event)` entry
    point: takes a juce::MidiMessage and dispatches on its type internally,
    rather than exposing one method per message type.

    MIDI channels are 1-based per JUCE convention; they map to 0-based
    oscillator indices (channels 1-3 select oscillators 0-2, see the
    top-level README).
*/
class MidiInterpreter
{
public:
    // NB: initialControlRegister/initialSustainRelease/initialFilterModeVolumeSelect should be the
    // real chip's power-on defaults (see SidChipAdapter::DEFAULT_CONTROL_REGISTER/
    // DEFAULT_SUSTAIN_RELEASE/DEFAULT_FILTER_MODE_VOLUME) - write-only SID registers can't be read
    // back reliably, so these shadow copies must be seeded explicitly by the caller rather than
    // assumed here. Mirrors sidi-web/src/MidiInterpreter.ts's constructor.
    explicit MidiInterpreter (ISidChip& sidChip, uint8_t initialControlRegister = 0, uint8_t initialSustainRelease = 0,
                               uint8_t initialFilterModeVolumeSelect = 0);

    void process (const juce::MidiMessage& message);

    // NB: Commits any frequency set directly (see ContinuousController::FrequencyLow/Mid/High and
    // frequencyRegister below) to the chip, as one low/high pair. Must be called before the chip
    // is next clocked - AdsrWorkaroundEngine::clockAndWrite does. Mirrors sidi-web's
    // MidiInterpreter.flush, less the control register bits that defers and this doesn't.
    void flush();

    // NB: Safe to call from any thread; used by the editor to display live
    // interpreter state (not reflected in the SID's own registers) without
    // touching the audio thread's data.
    int getLastPressedKey (int channel) const noexcept { return lastPressedKey[(size_t) channel].load (std::memory_order_relaxed); }
    uint8_t getRpnMsb (int channel) const noexcept { return rpnMsb[(size_t) channel].load (std::memory_order_relaxed); }
    uint8_t getRpnLsb (int channel) const noexcept { return rpnLsb[(size_t) channel].load (std::memory_order_relaxed); }
    uint8_t getMaxBendSemitones (int channel) const noexcept { return maxBendSemitones[(size_t) channel].load (std::memory_order_relaxed); }
    float getPitchBendAmount (int channel) const noexcept { return pitchBendAmount[(size_t) channel].load (std::memory_order_relaxed); }

    // NB: See ContinuousController::AdsrWorkaroundGlobal/AdsrWorkaroundChannel.
    // Global is a single engine-wide flag regardless of which channel the CC
    // arrived on; the per-channel flag only has an effect while global is on.
    bool isAdsrWorkaroundGlobalEnabled() const noexcept { return adsrWorkaroundGlobalEnabled.load (std::memory_order_relaxed); }
    bool isAdsrWorkaroundEnabledForChannel (int channel) const noexcept { return adsrWorkaroundChannelEnabled[(size_t) channel].load (std::memory_order_relaxed); }

    // NB: True after processNoteOn primed the ADSR registers to attack=0/
    // sustain=max on channel (see processNoteOn) and until releaseAdsrHold(channel)
    // - or a subsequent note off - clears it. The block-processing layer polls
    // this right after feeding a note-on through process() to know whether to
    // schedule a releaseAdsrHold() call ~30ms of chip time later.
    bool hasPendingAdsrRelease (int channel) const noexcept { return pendingAdsrRelease[(size_t) channel].load (std::memory_order_relaxed); }

    // NB: Restores the patch's real ATTACK_DECAY/SUSTAIN_RELEASE values in
    // place of processNoteOn's priming ones - the "fully controlled, audible
    // moment" once the ~30ms hold has given the envelope's rate counter time
    // to recapture (see processNoteOn and https://csdb.dk/forums/?roomid=14&topicid=159900).
    // GATE is left alone throughout - there's no TEST bit involved to release.
    // No-op if there's no pending hold on this channel (eg. it was already
    // cleared by a note off).
    void releaseAdsrHold (int channel);

    // NB: The other half of the workaround, and the half that actually deals
    // with the ADSR bug. The envelope steps whenever a 15-bit rate counter
    // reaches the period of the rate in force, and nothing ever resets that
    // counter. A note on that switches from a slow rate (a long decay or
    // release, so a long period) to a fast attack usually finds the counter
    // already past the new period, so it has to run all the way round - 32768
    // cycles, ~33ms - before the envelope moves at all. Nothing done at the
    // note on can avoid that, including processNoteOn's priming, which is
    // itself a switch to a fast rate.
    //
    // So the switch is made early instead, here: gate off, and attack/decay
    // and sustain/release of zero - the fastest rates there are. However long
    // the counter then takes to come round, by the time the note on is played
    // (the block-processing layer calls this ~40ms ahead of it - see
    // AdsrWorkaroundEngine) the envelope has run down to nothing and the
    // counter is ticking over on the shortest period, where an attack takes
    // hold at once. The cost is whatever was left of the previous note, which
    // is cut off that much early.
    //
    // Until that note on, the envelope registers belong to the restart:
    // changes to the patch's envelope are noted but not written (see
    // processController), and a note off writes nothing. Mirrors sidi-web's
    // MidiInterpreter.beginHardRestart.
    void beginHardRestart (int channel);

    // NB: True from beginHardRestart(channel) until that channel's next note on (or reset).
    bool isHardRestartActive (int channel) const noexcept { return hardRestartActive[(size_t) channel].load (std::memory_order_relaxed); }

private:
    void processNoteOn (const juce::MidiMessage& message);
    void processNoteOff (const juce::MidiMessage& message);
    void processPitchWheel (const juce::MidiMessage& message);
    void processController (const juce::MidiMessage& message);
    void resetOscillator (int channel);

    void updateFrequency (int channel);
    void writeFrequency (int channel);

    ISidChip& sid;

    double clockFrequencyHz = 985248.0; // NB: PAL clock, see sidi-web/src/ClockFrequencyHz.ts

    std::array<uint8_t, 3> attackDecay {};
    std::array<uint8_t, 3> sustainRelease {};
    uint8_t defaultSustainRelease = 0; // NB: What Reset restores sustain/release to, the caller's power-on value
    std::array<uint8_t, 3> controlRegister {};
    std::array<std::atomic<int>, 3> lastPressedKey { -1, -1, -1 };
    uint8_t filterResonanceSelect = 0;
    uint8_t filterModeVolumeSelect = 0;

    std::atomic<bool> adsrWorkaroundGlobalEnabled { false };
    std::array<std::atomic<bool>, 3> adsrWorkaroundChannelEnabled { false, false, false };
    std::array<std::atomic<bool>, 3> pendingAdsrRelease { false, false, false };
    std::array<std::atomic<bool>, 3> hardRestartActive { false, false, false };

    std::array<std::atomic<uint8_t>, 3> rpnMsb { 127, 127, 127 };
    std::array<std::atomic<uint8_t>, 3> rpnLsb { 127, 127, 127 };
    std::array<std::atomic<uint8_t>, 3> maxBendSemitones { 2, 2, 2 };
    std::array<std::atomic<float>, 3> pitchBendAmount { 0.0f, 0.0f, 0.0f };

    // NB: Direct frequency control. frequencyRegister shadows what each oscillator's frequency
    // registers hold, or are about to: a controller replaces its own bits of it, and
    // frequencyDirtyBits notes which bits those were. Nothing is written until flush(), for two
    // reasons. The controllers that make up one frequency arrive one at a time, and writing as
    // each arrived would put frequencies on the chip that nobody asked for. And it makes the
    // outcome the same whatever order the messages of one sample arrive in - a note on or pitch
    // wheel on that sample (see updateFrequency) fills in only the bits no controller has set,
    // before or after it - which a VST3 host doesn't keep (see ContinuousController.h). Mirrors
    // sidi-web's MidiInterpreter.
    std::array<uint16_t, 3> frequencyRegister {};
    std::array<uint16_t, 3> frequencyDirtyBits {};
};
