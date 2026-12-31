#include "AdsrWorkaroundEngine.h"
#include "ContinuousController.h"
#include <algorithm>
#include <cmath>

void AdsrWorkaroundEngine::prepare (double sampleRate)
{
    holdSamples = (int) std::round (holdDurationMs / 1000.0 * sampleRate);
    delaySamples = (int) std::round (hardRestartMs / 1000.0 * sampleRate);
    engaged = false;
    sampleCounter = 0;
    delayedMessages.clear();
    releaseAtSample.fill (-1);
    arrivedGlobalEnabled = false;
    arrivedChannelEnabled.fill (false);
    lastNoteOnPlayAtSample.fill (-1);
}

void AdsrWorkaroundEngine::clockAndWrite (ISidChip& sid, MidiInterpreter& interpreter, std::vector<int16_t>& sidOutputBuffer,
                                           juce::AudioBuffer<float>& buffer, int outputStart, int numSamplesToClock)
{
    // NB: Ahead of the early return - a message on the last sample of a block leaves nothing to
    // clock after it, and what it deferred still has to be written on that sample, not on the
    // next block's first
    interpreter.flush();

    if (numSamplesToClock <= 0)
        return;

    sid.clock (sidOutputBuffer.data(), numSamplesToClock);

    for (int channel = 0; channel < buffer.getNumChannels(); ++channel)
    {
        auto* channelData = buffer.getWritePointer (channel, outputStart);
        for (int i = 0; i < numSamplesToClock; ++i)
            channelData[i] = (float) sidOutputBuffer[(size_t) i] / 32768.0f;
    }
}

void AdsrWorkaroundEngine::runEventLoop (juce::AudioBuffer<float>& buffer, ISidChip& sid, MidiInterpreter& interpreter,
                                          std::vector<int16_t>& sidOutputBuffer, std::vector<ScheduledEvent> events,
                                          juce::int64 blockStartSample, int numSamples)
{
    // NB: Stable, so messages on the same sample stay in the order they arrived
    std::stable_sort (events.begin(), events.end(), [] (const ScheduledEvent& a, const ScheduledEvent& b)
    {
        return a.position != b.position ? a.position < b.position : a.kind < b.kind;
    });

    int currentSample = 0;
    size_t index = 0;

    while (index < events.size())
    {
        // NB: Copy, not reference - the insert() below can reallocate the vector.
        const ScheduledEvent event = events[index];

        const int delta = event.position - currentSample;
        if (delta > 0)
        {
            clockAndWrite (sid, interpreter, sidOutputBuffer, buffer, currentSample, delta);
            currentSample += delta;
        }

        if (event.kind == EventKind::hardRestart)
        {
            interpreter.beginHardRestart (event.channel);
        }
        else if (event.kind == EventKind::holdRelease)
        {
            interpreter.releaseAdsrHold (event.channel);
            releaseAtSample[(size_t) event.channel] = -1;
        }
        else
        {
            interpreter.process (event.message);

            // NB: This note on may have just armed a hold (see MidiInterpreter's
            // ADSR priming logic). It was armed *during* this same loop, so the
            // pre-sort at the top couldn't have known about it - if its release
            // falls within what's left of this block, splice a release event in
            // now instead of waiting for the next block's pre-scan of
            // releaseAtSample to (too late) pick it up.
            if (event.message.isNoteOn())
            {
                const int channel = event.message.getChannel() - 1;

                if (channel >= 0 && channel < 3 && interpreter.hasPendingAdsrRelease (channel))
                {
                    const juce::int64 releaseAt = blockStartSample + event.position + holdSamples;
                    releaseAtSample[(size_t) channel] = releaseAt;

                    const juce::int64 releasePosition = releaseAt - blockStartSample;
                    if (releasePosition >= currentSample && releasePosition < numSamples)
                    {
                        const ScheduledEvent release { (int) releasePosition, EventKind::holdRelease, {}, channel };

                        const auto insertBefore = std::upper_bound (
                            events.begin() + (long) index + 1, events.end(), release,
                            [] (const ScheduledEvent& a, const ScheduledEvent& b)
                            {
                                return a.position != b.position ? a.position < b.position : a.kind < b.kind;
                            });

                        events.insert (insertBefore, release);
                    }
                }
            }
        }

        ++index;
    }

    // NB: Unconditional, clockAndWrite has a flush to do even with nothing left to clock
    clockAndWrite (sid, interpreter, sidOutputBuffer, buffer, currentSample, numSamples - currentSample);
}

// NB: Called for every message as it arrives while engaged, ahead of its
// being queued to play delaySamples later. Keeps the as-arrived view of the
// workaround flags (see the header) up to date, and hard restarts the voice
// of a note on that'll be played with the workaround on.
//
// A note on gets no restart if it arrives before its voice's previous note on
// has been played: the restart would land on or before that note, cutting it
// off as (or before) it started, to no purpose. It goes ahead as it would
// have without one, primed and held.
void AdsrWorkaroundEngine::noteArrival (const juce::MidiMessage& message, juce::int64 arrivedAtSample, int position,
                                         std::vector<ScheduledEvent>& events)
{
    const int channel = message.getChannel() - 1;

    if (message.isController())
    {
        // NB: As MidiInterpreter::processController has them - global on any channel
        if (message.getControllerNumber() == ContinuousController::AdsrWorkaroundGlobal)
            arrivedGlobalEnabled = message.getControllerValue() >= 64;
        else if (message.getControllerNumber() == ContinuousController::AdsrWorkaroundChannel && channel >= 0 && channel < 3)
            arrivedChannelEnabled[(size_t) channel] = message.getControllerValue() >= 64;
    }
    else if (message.isNoteOn() && channel >= 0 && channel < 3)
    {
        if (arrivedGlobalEnabled
            && arrivedChannelEnabled[(size_t) channel]
            && lastNoteOnPlayAtSample[(size_t) channel] < arrivedAtSample)
            events.push_back ({ position, EventKind::hardRestart, {}, channel });

        lastNoteOnPlayAtSample[(size_t) channel] = arrivedAtSample + delaySamples;
    }
}

void AdsrWorkaroundEngine::processBlock (juce::AudioBuffer<float>& buffer, const juce::MidiBuffer& midiMessages,
                                          ISidChip& sid, MidiInterpreter& interpreter, std::vector<int16_t>& sidOutputBuffer)
{
    const int numSamples = buffer.getNumSamples();
    const bool globalEnabled = interpreter.isAdsrWorkaroundGlobalEnabled();
    const juce::int64 blockStartSample = sampleCounter;

    std::vector<ScheduledEvent> events;

    if (globalEnabled && ! engaged)
    {
        // NB: Everything up to here was applied as it arrived, so what
        // MidiInterpreter says is, for this one moment, also what has arrived
        engaged = true;
        arrivedGlobalEnabled = true;
        lastNoteOnPlayAtSample.fill (-1);

        for (int channel = 0; channel < 3; ++channel)
            arrivedChannelEnabled[(size_t) channel] = interpreter.isAdsrWorkaroundEnabledForChannel (channel);
    }
    else if (! globalEnabled && engaged)
    {
        // NB: See the class comment - whatever's still waiting is applied now
        engaged = false;

        for (auto& delayed : delayedMessages)
            events.push_back ({ 0, EventKind::message, delayed.message, -1 });

        delayedMessages.clear();
    }

    // NB: delayedMessages is in play order, so those due in this block are at the front
    while (! delayedMessages.empty() && delayedMessages.front().playAtSample < blockStartSample + numSamples)
    {
        const auto& delayed = delayedMessages.front();

        events.push_back ({ (int) (delayed.playAtSample - blockStartSample), EventKind::message, delayed.message, -1 });
        delayedMessages.pop_front();
    }

    for (const auto metadata : midiMessages)
    {
        const int position = metadata.samplePosition;
        const auto message = metadata.getMessage();

        if (! engaged)
        {
            events.push_back ({ position, EventKind::message, message, -1 });
            continue;
        }

        noteArrival (message, blockStartSample + position, position, events);

        // NB: A block longer than the delay plays some of its own messages
        if (position + delaySamples < numSamples)
            events.push_back ({ position + delaySamples, EventKind::message, message, -1 });
        else
            delayedMessages.push_back ({ blockStartSample + position + delaySamples, message });
    }

    // NB: Holds are released on schedule whether or not the workaround is
    // still engaged, so one armed just before it was turned off isn't left
    // with its priming values in the registers.
    for (int channel = 0; channel < 3; ++channel)
    {
        if (releaseAtSample[(size_t) channel] < 0)
            continue;

        const juce::int64 position = releaseAtSample[(size_t) channel] - blockStartSample;
        if (position < numSamples)
            events.push_back ({ (int) juce::jmax ((juce::int64) 0, position), EventKind::holdRelease, {}, channel });
    }

    runEventLoop (buffer, sid, interpreter, sidOutputBuffer, std::move (events), blockStartSample, numSamples);

    sampleCounter += numSamples;
}
