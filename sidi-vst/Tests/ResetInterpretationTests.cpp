#include "Support/FakeSidChip.h"
#include "../Source/MidiInterpreter.h"
#include "../Source/ContinuousController.h"
#include <juce_core/juce_core.h>
#include <algorithm>
#include <initializer_list>

// Covers CC 121 (Reset): restores one oscillator to its power-on defaults. Mirrors
// sidi-web/tests/reset.test.ts. Chip-wide state (filter mode, cutoff, resonance, volume) and the
// gate are deliberately left alone, and the value is ignored completely - the spec says it should
// be zero, but we act on it regardless.
//
// NB: Unlike sidi-web, this interpreter's flush() defers no control register writes - they go straight to
// the chip - so there are no deferred-write tests here.
class ResetInterpretationTests : public juce::UnitTest
{
public:
    ResetInterpretationTests() : juce::UnitTest ("Reset interpretation", "MidiInterpreter") {}

    void runTest() override
    {
        for (int value : { 0, 1, 63, 64, 127 })
            testActsRegardlessOfValue (value);

        testIgnoredOnChannelWithNoOscillator();

        for (int channel = 0; channel < 3; ++channel)
        {
            testClearsWaveformSyncRingAndTestBits (channel);
            testLeavesGateAlone (channel);
            testLeavesGateLowIfItWasLow (channel);
            testNoteOffAfterResetStillReleasesGate (channel);
            testRestoresEnvelopeRegisters (channel);
            testResetsEnvelopeShadowState (channel);
            testResetsPulseWidth (channel);
            testClearsOnlyThisOscillatorsFilterRouting (channel);
            testLeavesChipWideFilterAndVolumeStateUntouched (channel);
            testClearsPendingAdsrHoldAndRestoresDefaultEnvelope (channel);
            testDoesNotDisarmAdsrWorkaround (channel);
            testCentresPitchBendForNextNote (channel);
            testCentresPitchBendOnSoundingNote (channel);
            testRestoresDefaultPitchBendRange (channel);
            testResetsRpnSelectionToNull (channel);

            for (int other = 0; other < 3; ++other)
                if (other != channel)
                    testLeavesOtherOscillatorUntouched (channel, other);
        }
    }

private:
    static constexpr uint8_t defaultControlRegister = 0;
    static constexpr uint8_t defaultSustainRelease = 0xF0;
    static constexpr uint8_t defaultFilterModeVolume = 0x0F;

    // NB: Low/high frequency register bytes for middle C at the PAL clock
    static constexpr uint8_t middleCLo = 0x67;
    static constexpr uint8_t middleCHi = 0x11;

    static juce::MidiMessage cc (int channel, int controller, int value)
    {
        return juce::MidiMessage::controllerEvent (channel + 1, controller, value);
    }

    static juce::MidiMessage noteOn (int channel, int key)
    {
        return juce::MidiMessage::noteOn (channel + 1, key, (juce::uint8) 127);
    }

    static juce::MidiMessage noteOff (int channel, int key)
    {
        return juce::MidiMessage::noteOff (channel + 1, key);
    }

    static MidiInterpreter makeInterpreter (FakeSidChip& sid)
    {
        return MidiInterpreter (sid, defaultControlRegister, defaultSustainRelease, defaultFilterModeVolume);
    }

    static std::vector<int> controlRegisterWrites (const FakeSidChip& sid, int channel)
    {
        std::vector<int> values;

        for (const auto& write : sid.writeLog)
            if (write.offset == channel * 7 + 4)
                values.push_back (write.value);

        return values;
    }

    static bool wroteAnyOf (const FakeSidChip& sid, int firstOffset, int lastOffset)
    {
        return std::any_of (sid.writeLog.begin(), sid.writeLog.end(), [=] (const FakeSidChip::Write& write)
        {
            return write.offset >= firstOffset && write.offset <= lastOffset;
        });
    }

    void testActsRegardlessOfValue (int value)
    {
        beginTest ("Reset acts regardless of value " + juce::String (value));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        interpreter.process (cc (0, ContinuousController::Tri, 127));
        interpreter.process (cc (0, ContinuousController::PulseWidth, 127));

        interpreter.process (cc (0, ContinuousController::Reset, value));

        expectEquals ((int) sid.registers[4], 0x00);
        expectEquals ((int) sid.registers[2], 0x00);
        expectEquals ((int) sid.registers[3], 0x00);
    }

    void testIgnoredOnChannelWithNoOscillator()
    {
        beginTest ("Reset is ignored on a channel with no oscillator");

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        interpreter.process (cc (3, ContinuousController::Reset, 0));

        expect (sid.writeLog.empty());
    }

    void testClearsWaveformSyncRingAndTestBits (int channel)
    {
        beginTest ("Reset clears waveform, sync, ring and test bits, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        for (int controller : { ContinuousController::Tri, ContinuousController::Saw, ContinuousController::Pulse, ContinuousController::Noise,
                                ContinuousController::Sync, ContinuousController::Ring, ContinuousController::Test })
            interpreter.process (cc (channel, controller, 127));

        expectEquals ((int) sid.registers[(size_t) channel * 7 + 4], 0xFE);

        interpreter.process (cc (channel, ContinuousController::Reset, 0));

        expectEquals ((int) sid.registers[(size_t) channel * 7 + 4], 0x00);
    }

    void testLeavesGateAlone (int channel)
    {
        beginTest ("Reset leaves the gate alone so it cannot cut a sounding note, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        interpreter.process (cc (channel, ContinuousController::Noise, 127));
        interpreter.process (noteOn (channel, 60));
        sid.writeLog.clear();

        interpreter.process (cc (channel, ContinuousController::Reset, 0));

        // NB: Every control register write keeps gate (bit 0) high, none drops it, even transiently
        const auto writes = controlRegisterWrites (sid, channel);
        expect (! writes.empty());

        for (int value : writes)
            expectEquals (value & 0x01, 0x01);

        expectEquals ((int) sid.registers[(size_t) channel * 7 + 4], 0x01);
    }

    void testLeavesGateLowIfItWasLow (int channel)
    {
        beginTest ("Reset leaves the gate low if it was low, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        interpreter.process (cc (channel, ContinuousController::Tri, 127));
        interpreter.process (cc (channel, ContinuousController::Reset, 0));

        expectEquals ((int) sid.registers[(size_t) channel * 7 + 4] & 0x01, 0);
    }

    void testNoteOffAfterResetStillReleasesGate (int channel)
    {
        beginTest ("A note off after a reset still releases the gate, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        interpreter.process (noteOn (channel, 60));
        interpreter.process (cc (channel, ContinuousController::Reset, 0));
        interpreter.process (noteOff (channel, 60));

        expectEquals ((int) sid.registers[(size_t) channel * 7 + 4] & 0x01, 0);
    }

    void testRestoresEnvelopeRegisters (int channel)
    {
        beginTest ("Reset restores envelope registers to power-on defaults, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        for (int controller : { ContinuousController::Attack, ContinuousController::Decay, ContinuousController::Sustain, ContinuousController::Release })
            interpreter.process (cc (channel, controller, 127));

        interpreter.process (cc (channel, ContinuousController::Reset, 0));

        expectEquals ((int) sid.registers[(size_t) channel * 7 + 5], 0x00);
        expectEquals ((int) sid.registers[(size_t) channel * 7 + 6], (int) defaultSustainRelease);
    }

    void testResetsEnvelopeShadowState (int channel)
    {
        beginTest ("Reset resets the envelope shadow state, not just the registers, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        for (int controller : { ContinuousController::Attack, ContinuousController::Decay, ContinuousController::Sustain, ContinuousController::Release })
            interpreter.process (cc (channel, controller, 127));

        interpreter.process (cc (channel, ContinuousController::Reset, 0));

        // NB: Each CC read-modify-writes its nibble against the shadow, so a stale shadow shows up here
        interpreter.process (cc (channel, ContinuousController::Decay, 127));
        expectEquals ((int) sid.registers[(size_t) channel * 7 + 5], 0x0F);

        interpreter.process (cc (channel, ContinuousController::Release, 127));
        expectEquals ((int) sid.registers[(size_t) channel * 7 + 6], 0xFF);
    }

    void testResetsPulseWidth (int channel)
    {
        beginTest ("Reset resets pulse width, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        interpreter.process (cc (channel, ContinuousController::PulseWidth, 127));
        expectEquals ((int) sid.registers[(size_t) channel * 7 + 3], 0x0F);

        interpreter.process (cc (channel, ContinuousController::Reset, 0));

        expectEquals ((int) sid.registers[(size_t) channel * 7 + 2], 0x00);
        expectEquals ((int) sid.registers[(size_t) channel * 7 + 3], 0x00);
    }

    void testClearsOnlyThisOscillatorsFilterRouting (int channel)
    {
        beginTest ("Reset clears this oscillator's filter routing bit only, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        for (int oscillator = 0; oscillator < 3; ++oscillator)
            interpreter.process (cc (oscillator, ContinuousController::FilterEnable, 127));

        interpreter.process (cc (0, ContinuousController::FilterResonance, 127));
        interpreter.process (cc (channel, ContinuousController::Reset, 0));

        // NB: Resonance nibble (high) is chip-wide and survives, only this oscillator's routing bit drops
        expectEquals ((int) sid.registers[0x17], 0xF0 | (0b111 & ~(1 << channel)));
    }

    void testLeavesChipWideFilterAndVolumeStateUntouched (int channel)
    {
        beginTest ("Reset leaves chip-wide filter and volume state untouched, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        interpreter.process (cc (channel, ContinuousController::FilterCutoff, 100));
        interpreter.process (cc (channel, ContinuousController::FilterResonance, 100));
        interpreter.process (cc (channel, ContinuousController::FilterLowPass, 127));
        interpreter.process (cc (channel, ContinuousController::MainVolume, 64));
        sid.writeLog.clear();

        interpreter.process (cc (channel, ContinuousController::Reset, 0));

        expect (! wroteAnyOf (sid, 0x15, 0x16));
        expect (! wroteAnyOf (sid, 0x18, 0x18));

        // NB: The routing write to $17 is allowed, but must not disturb the resonance nibble
        for (const auto& write : sid.writeLog)
            if (write.offset == 0x17)
                expectEquals ((int) (write.value >> 4), 12); // NB: round (100 / 127 * 15)
    }

    void testLeavesOtherOscillatorUntouched (int channel, int other)
    {
        beginTest ("Reset on channel " + juce::String (channel) + " leaves oscillator " + juce::String (other) + " untouched");

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        interpreter.process (cc (other, ContinuousController::Tri, 127));
        interpreter.process (cc (other, ContinuousController::PulseWidth, 127));
        interpreter.process (cc (other, ContinuousController::Attack, 127));
        interpreter.process (noteOn (other, 60));
        sid.writeLog.clear();

        interpreter.process (cc (channel, ContinuousController::Reset, 0));

        expect (! wroteAnyOf (sid, other * 7, other * 7 + 6));

        // NB: Its shadow state too - a later nibble CC read-modify-writes against it
        interpreter.process (cc (other, ContinuousController::Decay, 127));
        expectEquals ((int) sid.registers[(size_t) other * 7 + 5], 0xFF);
    }

    void testClearsPendingAdsrHoldAndRestoresDefaultEnvelope (int channel)
    {
        beginTest ("Reset clears a pending ADSR hold and restores the default envelope, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        interpreter.process (cc (0, ContinuousController::AdsrWorkaroundGlobal, 127));
        interpreter.process (cc (channel, ContinuousController::AdsrWorkaroundChannel, 127));
        interpreter.process (noteOn (channel, 60));

        expect (interpreter.hasPendingAdsrRelease (channel));
        expectEquals ((int) sid.registers[(size_t) channel * 7 + 6], 0xF0);

        interpreter.process (cc (channel, ContinuousController::Reset, 0));

        expect (! interpreter.hasPendingAdsrRelease (channel));
        expectEquals ((int) sid.registers[(size_t) channel * 7 + 5], 0x00);
        expectEquals ((int) sid.registers[(size_t) channel * 7 + 6], (int) defaultSustainRelease);
    }

    void testDoesNotDisarmAdsrWorkaround (int channel)
    {
        beginTest ("Reset does not disarm the ADSR workaround, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        interpreter.process (cc (0, ContinuousController::AdsrWorkaroundGlobal, 127));
        interpreter.process (cc (channel, ContinuousController::AdsrWorkaroundChannel, 127));
        interpreter.process (cc (channel, ContinuousController::Reset, 0));

        expect (interpreter.isAdsrWorkaroundGlobalEnabled());
        expect (interpreter.isAdsrWorkaroundEnabledForChannel (channel));
    }

    void testCentresPitchBendForNextNote (int channel)
    {
        beginTest ("Reset centres pitch bend for the next note, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        interpreter.process (juce::MidiMessage::pitchWheel (channel + 1, 0x3FFF));
        interpreter.process (cc (channel, ContinuousController::Reset, 0));
        interpreter.process (noteOn (channel, 60));

        expectEquals ((int) sid.registers[(size_t) channel * 7], (int) middleCLo);
        expectEquals ((int) sid.registers[(size_t) channel * 7 + 1], (int) middleCHi);
        expectWithinAbsoluteError (interpreter.getPitchBendAmount (channel), 0.0f, 0.0001f);
    }

    void testCentresPitchBendOnSoundingNote (int channel)
    {
        beginTest ("Reset centres pitch bend on a note that is already sounding, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        interpreter.process (noteOn (channel, 60));
        interpreter.process (juce::MidiMessage::pitchWheel (channel + 1, 0x3FFF));
        expect (sid.registers[(size_t) channel * 7 + 1] != middleCHi || sid.registers[(size_t) channel * 7] != middleCLo);

        interpreter.process (cc (channel, ContinuousController::Reset, 0));

        expectEquals ((int) sid.registers[(size_t) channel * 7], (int) middleCLo);
        expectEquals ((int) sid.registers[(size_t) channel * 7 + 1], (int) middleCHi);
    }

    void testRestoresDefaultPitchBendRange (int channel)
    {
        beginTest ("Reset restores the default pitch bend range, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        // NB: RPN 0 (pitch bend range) = 12 semitones
        interpreter.process (cc (channel, ContinuousController::RpnMsb, 0));
        interpreter.process (cc (channel, ContinuousController::RpnLsb, 0));
        interpreter.process (cc (channel, ContinuousController::DataEntryMsb, 12));
        expectEquals ((int) interpreter.getMaxBendSemitones (channel), 12);

        interpreter.process (cc (channel, ContinuousController::Reset, 0));

        expectEquals ((int) interpreter.getMaxBendSemitones (channel), 2);
    }

    void testResetsRpnSelectionToNull (int channel)
    {
        beginTest ("Reset resets the RPN selection to null so a stray data entry is ignored, channel " + juce::String (channel));

        FakeSidChip sid;
        auto interpreter = makeInterpreter (sid);

        interpreter.process (cc (channel, ContinuousController::RpnMsb, 0));
        interpreter.process (cc (channel, ContinuousController::RpnLsb, 0));

        interpreter.process (cc (channel, ContinuousController::Reset, 0));

        expectEquals ((int) interpreter.getRpnMsb (channel), 127);
        expectEquals ((int) interpreter.getRpnLsb (channel), 127);

        interpreter.process (cc (channel, ContinuousController::DataEntryMsb, 12));
        expectEquals ((int) interpreter.getMaxBendSemitones (channel), 2);
    }
};

static ResetInterpretationTests resetInterpretationTests;
