#include "Support/FakeSidChip.h"
#include "../Source/MidiInterpreter.h"
#include "../Source/ContinuousController.h"
#include <juce_core/juce_core.h>

// Covers the "ADSR bug" workaround (see MidiInterpreter.cpp's processNoteOn
// comment): CC93/CC94 arm it, and a note on then zeroes the control register
// before raising GATE alone (no TEST - see https://csdb.dk/forums/?roomid=14&topicid=159900)
// and primes ATTACK_DECAY/SUSTAIN_RELEASE to attack=0/sustain=max, leaving a
// pending hold for releaseAdsrHold() to resolve later. The block/latency
// scheduling that decides *when* to call releaseAdsrHold() is covered
// separately by AdsrWorkaroundEngineTests.
class AdsrWorkaroundInterpretationTests : public juce::UnitTest
{
public:
    AdsrWorkaroundInterpretationTests() : juce::UnitTest ("ADSR workaround interpretation", "MidiInterpreter") {}

    void runTest() override
    {
        for (int channel = 0; channel < 3; ++channel)
        {
            testGlobalCcSetsFlagWithoutRegisterWrite (channel);
            testChannelCcSetsFlagWithoutRegisterWrite (channel);
            testChannelCcOnlyAffectsItsOwnChannel (channel);
            testNoteOnZeroesControlRegisterBeforeRaisingGateWhenWorkaroundActive (channel);
            testNoteOnDoesNotEngageWorkaroundWhenOnlyGlobalOn (channel);
            testNoteOnDoesNotEngageWorkaroundWhenOnlyChannelOn (channel);
            testReleaseAdsrHoldDoesNotTouchControlRegister (channel);
            testReleaseAdsrHoldIsNoOpWithoutPendingHold (channel);
            testRetriggerWhileHoldPendingReZeroesAndRaisesGate (channel);
            testNoteOffDuringPendingHoldClearsGateAndPending (channel);
            testNoteOnPrimesAdsrRegistersWhenWorkaroundActive (channel);
            testNoteOnDoesNotPrimeAdsrWhenWorkaroundInactive (channel);
            testReleaseAdsrHoldRestoresRealAdsrValues (channel);
            testNoteOffDuringPendingHoldRestoresRealAdsrValues (channel);

            testHardRestartTakesGateOffAndZeroesEnvelope (channel);
            testHardRestartEndsPendingHold (channel);
            testNoteOffDuringHardRestartWritesNothing (channel);
            testEnvelopeChangeDuringHardRestartIsHeldBack (channel);
            testNoteOnEndsHardRestart (channel);
            testNoteOnWithWorkaroundSinceTurnedOffRestoresRealEnvelope (channel);
            testEnvelopeChangesAreWrittenAgainOnceHardRestartHasEnded (channel);
            testResetEndsHardRestart (channel);
        }
    }

private:
    void testGlobalCcSetsFlagWithoutRegisterWrite (int channel)
    {
        beginTest ("AdsrWorkaroundGlobal CC sets the global flag without writing any register, channel "
                   + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        expect (! interpreter.isAdsrWorkaroundGlobalEnabled());

        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundGlobal, 127));
        expect (interpreter.isAdsrWorkaroundGlobalEnabled());
        expect (sid.writeLog.empty());

        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundGlobal, 0));
        expect (! interpreter.isAdsrWorkaroundGlobalEnabled());
        expect (sid.writeLog.empty());
    }

    void testChannelCcSetsFlagWithoutRegisterWrite (int channel)
    {
        beginTest ("AdsrWorkaroundChannel CC sets the per-channel flag without writing any register, channel "
                   + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        expect (! interpreter.isAdsrWorkaroundEnabledForChannel (channel));

        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundChannel, 127));
        expect (interpreter.isAdsrWorkaroundEnabledForChannel (channel));
        expect (sid.writeLog.empty());

        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundChannel, 0));
        expect (! interpreter.isAdsrWorkaroundEnabledForChannel (channel));
        expect (sid.writeLog.empty());
    }

    void testChannelCcOnlyAffectsItsOwnChannel (int channel)
    {
        beginTest ("AdsrWorkaroundChannel CC leaves the other channels' flags untouched, channel "
                   + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundChannel, 127));

        for (int other = 0; other < 3; ++other)
            expect (interpreter.isAdsrWorkaroundEnabledForChannel (other) == (other == channel));
    }

    void testNoteOnZeroesControlRegisterBeforeRaisingGateWhenWorkaroundActive (int channel)
    {
        beginTest ("note on zeroes the control register then raises GATE alone (no TEST) when global and channel workaround are both on, channel "
                   + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundGlobal, 127));
        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundChannel, 127));

        expect (! interpreter.hasPendingAdsrRelease (channel));

        interpreter.process (juce::MidiMessage::noteOn (channel + 1, 60, (juce::uint8) 127));

        const int address = channel * 7 + 4;
        std::vector<uint8_t> controlRegisterWrites;
        for (auto& write : sid.writeLog)
            if (write.offset == address)
                controlRegisterWrites.push_back (write.value);

        expectEquals ((int) controlRegisterWrites.size(), 2);
        if (controlRegisterWrites.size() == 2)
        {
            expectEquals ((int) controlRegisterWrites[0], 0x00); // control register zeroed first
            expectEquals ((int) controlRegisterWrites[1], 0x01); // GATE alone raised, no TEST
        }

        expect (interpreter.hasPendingAdsrRelease (channel));
    }

    void testNoteOnDoesNotEngageWorkaroundWhenOnlyGlobalOn (int channel)
    {
        beginTest ("note on does not zero the control register or prime ADSR when only the global flag is on, channel "
                   + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundGlobal, 127));
        interpreter.process (juce::MidiMessage::noteOn (channel + 1, 60, (juce::uint8) 127));

        const int address = channel * 7 + 4;
        std::vector<uint8_t> controlRegisterWrites;
        for (auto& write : sid.writeLog)
            if (write.offset == address)
                controlRegisterWrites.push_back (write.value);

        expectEquals ((int) controlRegisterWrites.size(), 1);
        if (! controlRegisterWrites.empty())
            expectEquals ((int) controlRegisterWrites.back(), 0x01); // plain GATE, no priming write

        expect (! interpreter.hasPendingAdsrRelease (channel));
    }

    void testNoteOnDoesNotEngageWorkaroundWhenOnlyChannelOn (int channel)
    {
        beginTest ("note on does not zero the control register or prime ADSR when only the per-channel flag is on (global still off), channel "
                   + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundChannel, 127));
        interpreter.process (juce::MidiMessage::noteOn (channel + 1, 60, (juce::uint8) 127));

        const int address = channel * 7 + 4;
        std::vector<uint8_t> controlRegisterWrites;
        for (auto& write : sid.writeLog)
            if (write.offset == address)
                controlRegisterWrites.push_back (write.value);

        expectEquals ((int) controlRegisterWrites.size(), 1);
        if (! controlRegisterWrites.empty())
            expectEquals ((int) controlRegisterWrites.back(), 0x01); // plain GATE, no priming write

        expect (! interpreter.hasPendingAdsrRelease (channel));
    }

    void testReleaseAdsrHoldDoesNotTouchControlRegister (int channel)
    {
        beginTest ("releaseAdsrHold leaves the control register untouched - there's no TEST bit to release, channel "
                   + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundGlobal, 127));
        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundChannel, 127));
        interpreter.process (juce::MidiMessage::noteOn (channel + 1, 60, (juce::uint8) 127));

        const int address = channel * 7 + 4;
        const uint8_t controlRegisterAfterNoteOn = sid.registers[(size_t) address];
        sid.writeLog.clear();

        interpreter.releaseAdsrHold (channel);

        for (auto& write : sid.writeLog)
            expect (write.offset != address);

        expectEquals ((int) sid.registers[(size_t) address], (int) controlRegisterAfterNoteOn); // GATE still on, untouched
        expect (! interpreter.hasPendingAdsrRelease (channel));
    }

    void testReleaseAdsrHoldIsNoOpWithoutPendingHold (int channel)
    {
        beginTest ("releaseAdsrHold is a no-op when there's no pending hold, channel " + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        interpreter.process (juce::MidiMessage::noteOn (channel + 1, 60, (juce::uint8) 127));
        sid.writeLog.clear();

        interpreter.releaseAdsrHold (channel);

        expect (sid.writeLog.empty());
    }

    void testRetriggerWhileHoldPendingReZeroesAndRaisesGate (int channel)
    {
        beginTest ("a second note on while a hold is still pending zeroes the control register and re-raises GATE, channel "
                   + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundGlobal, 127));
        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundChannel, 127));
        interpreter.process (juce::MidiMessage::noteOn (channel + 1, 60, (juce::uint8) 127));

        sid.writeLog.clear();

        // Second drum hit on the same voice before the first hold resolved.
        interpreter.process (juce::MidiMessage::noteOn (channel + 1, 64, (juce::uint8) 127));

        const int address = channel * 7 + 4;
        std::vector<uint8_t> controlRegisterWrites;
        for (auto& write : sid.writeLog)
            if (write.offset == address)
                controlRegisterWrites.push_back (write.value);

        expectEquals ((int) controlRegisterWrites.size(), 2);
        if (controlRegisterWrites.size() == 2)
        {
            expectEquals ((int) controlRegisterWrites[0], 0x00); // zeroed again for a guaranteed edge
            expectEquals ((int) controlRegisterWrites[1], 0x01); // GATE back up, still no TEST
        }

        expect (interpreter.hasPendingAdsrRelease (channel));
    }

    void testNoteOffDuringPendingHoldClearsGateAndPending (int channel)
    {
        beginTest ("note off while a hold is still pending clears GATE and the pending flag, channel "
                   + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundGlobal, 127));
        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundChannel, 127));
        interpreter.process (juce::MidiMessage::noteOn (channel + 1, 60, (juce::uint8) 127));

        interpreter.process (juce::MidiMessage::noteOff (channel + 1, 60));

        const int address = channel * 7 + 4;
        expectEquals (sid.registers[(size_t) address] & 0x01, 0x00);
        expect (! interpreter.hasPendingAdsrRelease (channel));

        // releaseAdsrHold arriving late (already scheduled before the note off
        // beat it) must not resurrect the hold or write anything further.
        sid.writeLog.clear();
        interpreter.releaseAdsrHold (channel);
        expect (sid.writeLog.empty());
    }

    // NB: Sets attack/decay/sustain/release CCs to 127 - each maps to nibble 0xF
    // (see AdsrEnvelopeInterpretationTests.cpp), giving a real attackDecay/
    // sustainRelease of 0xFF/0xFF, unambiguously distinct from the priming
    // values (0x00/0xF0) these tests check against.
    void setMaxAdsrValues (MidiInterpreter& interpreter, int channel)
    {
        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::Attack, 127));
        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::Decay, 127));
        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::Sustain, 127));
        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::Release, 127));
    }

    void testNoteOnPrimesAdsrRegistersWhenWorkaroundActive (int channel)
    {
        beginTest ("note on primes ATTACK_DECAY/SUSTAIN_RELEASE to attack=0/sustain=max when the workaround is active, channel "
                   + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        setMaxAdsrValues (interpreter, channel);
        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundGlobal, 127));
        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundChannel, 127));

        interpreter.process (juce::MidiMessage::noteOn (channel + 1, 60, (juce::uint8) 127));

        const int adsrOffset = channel * 7 + 5;
        expectEquals ((int) sid.registers[(size_t) adsrOffset], 0x00);
        expectEquals ((int) sid.registers[(size_t) adsrOffset + 1], 0xF0);
    }

    void testNoteOnDoesNotPrimeAdsrWhenWorkaroundInactive (int channel)
    {
        beginTest ("note on leaves the real ATTACK_DECAY/SUSTAIN_RELEASE values untouched when the workaround is inactive, channel "
                   + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        setMaxAdsrValues (interpreter, channel);
        interpreter.process (juce::MidiMessage::noteOn (channel + 1, 60, (juce::uint8) 127));

        const int adsrOffset = channel * 7 + 5;
        expectEquals ((int) sid.registers[(size_t) adsrOffset], 0xFF);
        expectEquals ((int) sid.registers[(size_t) adsrOffset + 1], 0xFF);
    }

    void testReleaseAdsrHoldRestoresRealAdsrValues (int channel)
    {
        beginTest ("releaseAdsrHold restores the patch's real ADSR values, channel " + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        setMaxAdsrValues (interpreter, channel);
        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundGlobal, 127));
        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundChannel, 127));
        interpreter.process (juce::MidiMessage::noteOn (channel + 1, 60, (juce::uint8) 127));

        interpreter.releaseAdsrHold (channel);

        const int adsrOffset = channel * 7 + 5;
        expectEquals ((int) sid.registers[(size_t) adsrOffset], 0xFF);
        expectEquals ((int) sid.registers[(size_t) adsrOffset + 1], 0xFF);
    }

    void testNoteOffDuringPendingHoldRestoresRealAdsrValues (int channel)
    {
        beginTest ("note off while a hold is still pending restores the patch's real ADSR values, channel "
                   + juce::String (channel));

        FakeSidChip sid;
        MidiInterpreter interpreter (sid);

        setMaxAdsrValues (interpreter, channel);
        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundGlobal, 127));
        interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, ContinuousController::AdsrWorkaroundChannel, 127));
        interpreter.process (juce::MidiMessage::noteOn (channel + 1, 60, (juce::uint8) 127));

        interpreter.process (juce::MidiMessage::noteOff (channel + 1, 60));

        const int adsrOffset = channel * 7 + 5;
        expectEquals ((int) sid.registers[(size_t) adsrOffset], 0xFF);
        expectEquals ((int) sid.registers[(size_t) adsrOffset + 1], 0xFF);
    }

    // The other half of the workaround - see MidiInterpreter::beginHardRestart.
    // When it's called (ahead of a note on) is covered by
    // AdsrWorkaroundEngineTests.cpp, and what it does to a real chip's
    // envelope by AdsrWorkaroundRetriggerTests.cpp.

    // NB: With the saw waveform on, as SidChipAdapter starts every voice, a
    // real envelope of 0xFF/0xFF, and the workaround on unless told otherwise
    struct HardRestartFixture
    {
        FakeSidChip sid;
        MidiInterpreter interpreter { sid, 0x20 };
        int channel;

        explicit HardRestartFixture (int channelToUse, bool workaround = true) : channel (channelToUse)
        {
            for (int controller : { ContinuousController::Attack, ContinuousController::Decay, ContinuousController::Sustain, ContinuousController::Release })
                control (controller, 127);

            control (ContinuousController::AdsrWorkaroundGlobal, workaround ? 127 : 0);
            control (ContinuousController::AdsrWorkaroundChannel, workaround ? 127 : 0);
            sid.writeLog.clear();
        }

        void control (int controller, int value) { interpreter.process (juce::MidiMessage::controllerEvent (channel + 1, controller, value)); }
        void noteOn() { interpreter.process (juce::MidiMessage::noteOn (channel + 1, 60, (juce::uint8) 127)); }
        void noteOff() { interpreter.process (juce::MidiMessage::noteOff (channel + 1, 60)); }

        // NB: Every write since the log was last cleared, as "register=value"
        // joined with spaces, the register relative to this voice's first
        juce::String writes() const
        {
            juce::StringArray all;

            for (const auto& write : sid.writeLog)
                all.add (juce::String (write.offset - channel * 7) + "=" + juce::String::toHexString (write.value));

            return all.joinIntoString (" ");
        }
    };

    void testHardRestartTakesGateOffAndZeroesEnvelope (int channel)
    {
        beginTest ("beginHardRestart takes the gate off, keeping the waveform, and zeroes attack/decay and sustain/release, channel "
                   + juce::String (channel));

        HardRestartFixture fixture (channel);

        fixture.noteOn();
        fixture.interpreter.releaseAdsrHold (channel);
        fixture.sid.writeLog.clear();

        fixture.interpreter.beginHardRestart (channel);

        expectEquals (fixture.writes(), juce::String ("4=20 5=0 6=0"));
        expect (fixture.interpreter.isHardRestartActive (channel));
    }

    void testHardRestartEndsPendingHold (int channel)
    {
        beginTest ("beginHardRestart ends a hold that is still pending, whose release then writes nothing, channel " + juce::String (channel));

        HardRestartFixture fixture (channel);

        fixture.noteOn();
        fixture.interpreter.beginHardRestart (channel);

        expect (! fixture.interpreter.hasPendingAdsrRelease (channel));

        fixture.sid.writeLog.clear();
        fixture.interpreter.releaseAdsrHold (channel);

        expectEquals (fixture.writes(), juce::String());
    }

    void testNoteOffDuringHardRestartWritesNothing (int channel)
    {
        beginTest ("a note off during a hard restart writes nothing, channel " + juce::String (channel));

        HardRestartFixture fixture (channel);

        fixture.noteOn();
        fixture.interpreter.releaseAdsrHold (channel);
        fixture.interpreter.beginHardRestart (channel);
        fixture.sid.writeLog.clear();

        fixture.noteOff();

        expectEquals (fixture.writes(), juce::String());
        expect (fixture.interpreter.isHardRestartActive (channel));
        expectEquals (fixture.interpreter.getLastPressedKey (channel), -1);
    }

    void testEnvelopeChangeDuringHardRestartIsHeldBack (int channel)
    {
        beginTest ("a change to the envelope during a hard restart isn't written until the next note on's hold is released, channel "
                   + juce::String (channel));

        HardRestartFixture fixture (channel);

        fixture.interpreter.beginHardRestart (channel);
        fixture.sid.writeLog.clear();

        fixture.control (ContinuousController::Decay, 0);
        fixture.control (ContinuousController::Release, 0);

        expectEquals (fixture.writes(), juce::String());

        fixture.noteOn();
        fixture.sid.writeLog.clear();
        fixture.interpreter.releaseAdsrHold (channel);

        expectEquals (fixture.writes(), juce::String ("5=f0 6=f0"));
    }

    void testNoteOnEndsHardRestart (int channel)
    {
        beginTest ("the next note on ends a hard restart, primed and gated as any other, channel " + juce::String (channel));

        HardRestartFixture fixture (channel);

        fixture.interpreter.beginHardRestart (channel);
        fixture.sid.writeLog.clear();

        fixture.noteOn();

        // NB: 0 and 1 are the frequency registers
        expect (fixture.writes().endsWith ("4=0 5=0 6=f0 4=21"));
        expect (! fixture.interpreter.isHardRestartActive (channel));
        expect (fixture.interpreter.hasPendingAdsrRelease (channel));
    }

    void testNoteOnWithWorkaroundSinceTurnedOffRestoresRealEnvelope (int channel)
    {
        beginTest ("a note on arriving with the workaround since turned off puts the patch's real envelope back before raising the gate, channel "
                   + juce::String (channel));

        HardRestartFixture fixture (channel);

        fixture.interpreter.beginHardRestart (channel);
        fixture.control (ContinuousController::AdsrWorkaroundChannel, 0);
        fixture.sid.writeLog.clear();

        fixture.noteOn();

        expect (fixture.writes().endsWith (" 5=ff 6=ff 4=21"));
        expect (! fixture.writes().contains ("4=20"));
        expect (! fixture.interpreter.isHardRestartActive (channel));
        expect (! fixture.interpreter.hasPendingAdsrRelease (channel));
    }

    void testEnvelopeChangesAreWrittenAgainOnceHardRestartHasEnded (int channel)
    {
        beginTest ("envelope changes are written as they arrive again once a hard restart has ended, channel " + juce::String (channel));

        HardRestartFixture fixture (channel);

        fixture.interpreter.beginHardRestart (channel);
        fixture.noteOn();
        fixture.interpreter.releaseAdsrHold (channel);
        fixture.sid.writeLog.clear();

        fixture.control (ContinuousController::Decay, 0);

        expectEquals (fixture.writes(), juce::String ("5=f0"));
    }

    void testResetEndsHardRestart (int channel)
    {
        beginTest ("a reset ends a hard restart, putting the default envelope in place of its values, channel " + juce::String (channel));

        HardRestartFixture fixture (channel);

        fixture.interpreter.beginHardRestart (channel);
        fixture.control (ContinuousController::Reset, 127);

        expect (! fixture.interpreter.isHardRestartActive (channel));

        fixture.sid.writeLog.clear();
        fixture.control (ContinuousController::Decay, 127);

        expectEquals (fixture.writes(), juce::String ("5=f"));
    }
};

static AdsrWorkaroundInterpretationTests adsrWorkaroundInterpretationTests;
