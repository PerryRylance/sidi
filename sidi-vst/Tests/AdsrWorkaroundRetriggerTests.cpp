#include "../Source/AdsrWorkaroundEngine.h"
#include "../Source/ContinuousController.h"
#include "../Source/MidiInterpreter.h"
#include "../Source/SidChipAdapter.h"
#include "SID.h"
#include <juce_audio_basics/juce_audio_basics.h>
#include <algorithm>
#include <cmath>
#include <memory>
#include <vector>

// Covers what the ADSR workaround is for, measured on the real chip rather
// than by the registers written (see AdsrWorkaroundInterpretationTests.cpp
// and AdsrWorkaroundEngineTests.cpp for those): a note that re-triggers a
// voice must start its attack when the note is played, not up to ~33ms later.
// Mirrors sidi-web/tests/adsrWorkaroundRetrigger.test.ts.
//
// The SID's envelope steps whenever a 15-bit rate counter reaches the period
// of the rate in force, and that counter is never reset. Going from a slow
// rate (a long decay or release, so a long period) to a fast one (attack 0,
// period 9) usually finds the counter already past the new period, so it has
// to run all the way round - 32768 cycles, 33.3ms on PAL - before the
// envelope moves at all. Nothing written at the note on can avoid that; the
// voice has to be put on a fast rate, gate off, around 40ms beforehand (the
// "hard restart").
//
// A plugin can't see a note coming, so while the workaround is on everything
// it's sent is played 40ms after it arrived (see AdsrWorkaroundEngine), and
// "the note on" below is when a note is played, not when it arrived.
//
// The shape is the bass/kick line this was found on: a note every 686ms
// (30240 samples) on the third voice - the one whose envelope the chip lets
// us read back, at $1C - each ending as the next begins, sustain 0, and a
// decay long enough to still be ringing at the next note.
class AdsrWorkaroundRetriggerTests : public juce::UnitTest
{
public:
    AdsrWorkaroundRetriggerTests() : juce::UnitTest ("ADSR workaround on re-triggered notes", "AdsrWorkaroundEngine") {}

    static constexpr double sampleRate = 44100.0;
    static constexpr int midiChannel = 3;
    static constexpr int key = 36;
    static constexpr int notePeriodSamples = 30240;
    static constexpr int envelopeRegister = 0x1C;

    // NB: round(0.040 * 44100) - how long after it arrives a message is played while the workaround is on
    static constexpr int delaySamples = 1764;

    // NB: 11 samples is a quarter of a millisecond, the resolution the envelope is read at
    static constexpr int stepSamples = 11;
    static constexpr double stepMs = stepSamples / sampleRate * 1000.0;

    void runTest() override
    {
        for (int decay = 6; decay <= 13; ++decay)
            testRetriggeredNotesAttackOnTime (decay);

        testAttacksLandOnTimeWhileDecayClimbs();

        testSlowReleaseDoesNotDelayTheNextAttack (10, 34);
        testSlowReleaseDoesNotDelayTheNextAttack (10, 86);
        testSlowReleaseDoesNotDelayTheNextAttack (13, 34);
        testSlowReleaseDoesNotDelayTheNextAttack (13, 86);
        testSlowReleaseDoesNotDelayTheNextAttack (13, 343);

        testPreviousNoteRingsUntilItsHardRestart();
        testVoiceWithoutWorkaroundIsLeftAsItWas();
    }

private:
    struct Message
    {
        int sample;
        juce::MidiMessage message;
    };

    struct Note
    {
        int lengthSamples; // from this note on to its note off; the next note on is always notePeriodSamples after this one
        int decay;         // 0-15, set as the note on arrives, ahead of it; -1 to leave it alone
    };

    // NB: A 4-bit register value as the 7-bit CC value MidiInterpreter maps back onto it
    static int nibble (int value) { return (int) std::round (value / 15.0 * 127.0); }

    static std::vector<Message> song (const std::vector<Note>& notes, bool workaround = true, int release = 0)
    {
        std::vector<Message> messages {
            { 0, juce::MidiMessage::controllerEvent (midiChannel, ContinuousController::Attack, 0) },
            { 0, juce::MidiMessage::controllerEvent (midiChannel, ContinuousController::Sustain, 0) },
            { 0, juce::MidiMessage::controllerEvent (midiChannel, ContinuousController::Release, nibble (release)) },
        };

        int sample = 0;

        for (const auto& note : notes)
        {
            if (note.decay >= 0)
                messages.push_back ({ sample, juce::MidiMessage::controllerEvent (midiChannel, ContinuousController::Decay, nibble (note.decay)) });

            messages.push_back ({ sample, juce::MidiMessage::noteOn (midiChannel, key, (juce::uint8) 127) });
            messages.push_back ({ sample + note.lengthSamples, juce::MidiMessage::noteOff (midiChannel, key) });

            sample += notePeriodSamples;
        }

        // NB: The workaround is switched on a block ahead of everything else, as the README asks
        for (auto& message : messages)
            message.sample += stepSamples;

        messages.insert (messages.begin(), {
            { 0, juce::MidiMessage::controllerEvent (midiChannel, ContinuousController::AdsrWorkaroundGlobal, workaround ? 127 : 0) },
            { 0, juce::MidiMessage::controllerEvent (midiChannel, ContinuousController::AdsrWorkaroundChannel, workaround ? 127 : 0) },
        });

        return messages;
    }

    // NB: The third voice's envelope, 0-255, read every stepSamples, as the
    // plugin itself would produce it (see NewProjectAudioProcessor::prepareToPlay
    // and processBlock) for the given messages plus a second of tail.
    static std::vector<int> renderEnvelope (const std::vector<Message>& messages)
    {
        reSIDfp::SID sid;
        sid.setChipModel (reSIDfp::CSG8580);
        sid.setSamplingParameters (985248.0, reSIDfp::RESAMPLE, sampleRate);

        SidChipAdapter adapter (sid);
        MidiInterpreter interpreter (adapter, SidChipAdapter::DEFAULT_CONTROL_REGISTER, SidChipAdapter::DEFAULT_SUSTAIN_RELEASE,
                                     SidChipAdapter::DEFAULT_FILTER_MODE_VOLUME);
        AdsrWorkaroundEngine engine;
        engine.prepare (sampleRate);

        std::vector<int16_t> sidOutputBuffer (8192);
        juce::AudioBuffer<float> buffer (2, stepSamples);
        std::vector<int> envelope;

        const int numSteps = (messages.back().sample + (int) sampleRate) / stepSamples;
        size_t next = 0;

        for (int step = 0; step < numSteps; ++step)
        {
            const int blockStart = step * stepSamples;
            juce::MidiBuffer midi;

            for (; next < messages.size() && messages[next].sample < blockStart + stepSamples; ++next)
                midi.addEvent (messages[next].message, messages[next].sample - blockStart);

            engine.processBlock (buffer, midi, adapter, interpreter, sidOutputBuffer);
            envelope.push_back (sid.read (envelopeRegister));
        }

        return envelope;
    }

    // NB: The step in which note `index` is played. The envelope read at that
    // step (after its stepSamples have been clocked) has seen its note on;
    // the one before hasn't.
    static int noteOnStep (int index, bool workaround = true)
    {
        const int sample = stepSamples + index * notePeriodSamples + (workaround ? delaySamples : 0);

        return sample / stepSamples;
    }

    // NB: How long after it's played a note's envelope takes to get to the
    // top. The chip's fastest attack (0) is nominally 2ms.
    static double attackDelayMs (const std::vector<int>& envelope, int index, bool workaround = true)
    {
        const int start = noteOnStep (index, workaround);
        int step = start;

        while (step < (int) envelope.size() && envelope[(size_t) step] < 250)
            ++step;

        return (step - start) * stepMs;
    }

    static int levelJustBefore (const std::vector<int>& envelope, int index, bool workaround = true)
    {
        return envelope[(size_t) noteOnStep (index, workaround) - 1];
    }

    void expectAttacksOnTime (const std::vector<int>& envelope, int numNotes)
    {
        for (int index = 1; index < numNotes; ++index)
        {
            const auto note = "note " + juce::String (index + 1);

            expectLessOrEqual (attackDelayMs (envelope, index), 5.0, note + " reached its peak late");
            expectEquals (levelJustBefore (envelope, index), 0, note + " began before the last had been silenced");
        }
    }

    void testRetriggeredNotesAttackOnTime (int decay)
    {
        beginTest ("a note that ends as the next begins doesn't delay the next note's attack, with a decay of " + juce::String (decay));

        std::vector<Note> notes (5, { notePeriodSamples, -1 });
        notes[0].decay = decay;

        expectAttacksOnTime (renderEnvelope (song (notes)), (int) notes.size());
    }

    void testAttacksLandOnTimeWhileDecayClimbs()
    {
        beginTest ("every attack lands as its note is played while the decay climbs from note to note, as in the song this was found on");

        std::vector<Note> notes;
        for (int decay : { 6, 6, 7, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13 })
            notes.push_back ({ notePeriodSamples, decay });

        expectAttacksOnTime (renderEnvelope (song (notes)), (int) notes.size());
    }

    void testSlowReleaseDoesNotDelayTheNextAttack (int release, int gapMs)
    {
        beginTest ("a slow release (" + juce::String (release) + ") doesn't delay the next note's attack, even with the gate already off for "
                   + juce::String (gapMs) + "ms");

        // NB: A gap between notes only avoids the delay by itself if the
        // release is fast. On a slow one the rate counter is still on a long
        // period however long the gate has been off.
        const int length = notePeriodSamples - (int) std::round (gapMs / 1000.0 * sampleRate);

        std::vector<Note> notes (5, { length, -1 });
        notes[0].decay = 10;

        expectAttacksOnTime (renderEnvelope (song (notes, true, release)), (int) notes.size());
    }

    void testPreviousNoteRingsUntilItsHardRestart()
    {
        beginTest ("the previous note is left to ring until 40ms before the next is played");

        std::vector<Note> notes (4, { notePeriodSamples, -1 });
        notes[0].decay = 13;

        const auto envelope = renderEnvelope (song (notes));

        // NB: A decay of 13 takes 9 seconds, so 41ms before the next note the
        // first is still most of the way up - and has to still be falling at
        // its own rate, not on its way to silence
        for (int index = 1; index < (int) notes.size(); ++index)
        {
            const int before = noteOnStep (index) - (int) std::ceil (41.0 / stepMs);
            const int earlier = before - (int) std::ceil (100.0 / stepMs);

            expectGreaterThan (envelope[(size_t) before], 150);
            expectLessThan (envelope[(size_t) earlier] - envelope[(size_t) before], 10);
        }
    }

    void testVoiceWithoutWorkaroundIsLeftAsItWas()
    {
        beginTest ("with the workaround off, notes are played as they arrive, late attack and all");

        // NB: Pins the chip's own behaviour, so the tests above can't pass by
        // the delay having gone away for some other reason (eg. a change of
        // chip model or clock)
        std::vector<Note> notes (5, { notePeriodSamples, -1 });
        notes[0].decay = 10;

        const auto envelope = renderEnvelope (song (notes, false));

        for (int index = 1; index < (int) notes.size(); ++index)
        {
            expectGreaterThan (attackDelayMs (envelope, index, false), 20.0);
            expectGreaterThan (levelJustBefore (envelope, index, false), 0);
        }
    }
};

static AdsrWorkaroundRetriggerTests adsrWorkaroundRetriggerTests;
