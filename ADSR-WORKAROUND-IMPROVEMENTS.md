Your hunch is right: on every re-triggered note the attack fires about 33 ms after the note-on, so the kick sweep and the note's attack don't line up. The MIDI is fine; the delay comes from the SID's envelope delay bug, which sidi's ADSR workaround doesn't prevent.

What happens at each note-on

I rendered Song.ts with an instrumented copy of the render loop (byte-identical output to sidi render), logging every register write and reading voice 3's envelope directly.

1. Note-on (0 ms): the note-off and note-on land on the same tick. sidi writes attack/decay 0 and gates the voice, but the envelope doesn't move. Its rate counter has to wrap first, which takes up to 32,768 cycles (33.3 ms).
2. 0–33 ms: the envelope sits frozen at whatever the previous note had decayed to, while the kick sweep is already running from the top.
3. 30 ms: sidi's hold expires and writes the real decay and sustain. This is before the attack has happened, so the hold achieves nothing here.
4. 33–35 ms: the attack finally fires and the envelope jumps to full. By then the sweep has fallen from +34 to about +15 semitones.

So the loud part of every kick starts 33 ms late and 19 semitones down. That is true from the second note onwards; you just can't hear the first 33 ms while the previous note has fully died.

Why it shows up around 10 s

The decay ramp only has 4 bits on the chip, and the SID's decay times jump sharply in the middle of the range. Notes are 686 ms apart, so once the decay outlasts that, the previous note is still ringing when the next sweep starts:

┌────────┬─────────────┬────────────┬───────────────────────────────┐
│  From  │ Decay value │ Decay time │ Envelope left at next note-on │
├────────┼─────────────┼────────────┼───────────────────────────────┤
│ 0.7 s  │ 6–8         │ 204–300 ms │ 0 (silent)                    │
├────────┼─────────────┼────────────┼───────────────────────────────┤
│ 7.5 s  │ 9           │ 750 ms     │ 4 / 255                       │
├────────┼─────────────┼────────────┼───────────────────────────────┤
│ 10.3 s │ 10          │ 1.5 s      │ 12, then 32 / 255             │
├────────┼─────────────┼────────────┼───────────────────────────────┤
│ 12.3 s │ 11          │ 2.4 s      │ 72 / 255                      │
├────────┼─────────────┼────────────┼───────────────────────────────┤
│ 15.1 s │ 12          │ 3 s        │ 92 / 255                      │
├────────┼─────────────┼────────────┼───────────────────────────────┤
│ 17.8 s │ 13          │ 9 s        │ ~200 / 255                    │
└────────┴─────────────┴────────────┴───────────────────────────────┘

At 10.97 s the top of the sweep plays at about −18 dB for 33 ms, then the full-level attack lands. That is two onsets 33 ms apart, which is the doubling you hear. Later the leftover level is high enough that it reads more as one continuous tone.

The delay also jitters at long decays: it stays within 30–33 ms up to decay 12, then one note at decay 13 came in at 23 ms.

Fix

End each note at least 34 ms before the next one starts. The gate-off lets the counter wrap during the gap, so the next attack is immediate. I tested this by shifting the note-offs in the rendered event list, without touching your files:

┌─────────────────────────┬─────────────────────────────────────────┐
│ Gap before next note-on │              Attack delay               │
├─────────────────────────┼─────────────────────────────────────────┤
│ 0 (current)             │ 33 ms                                   │
├─────────────────────────┼─────────────────────────────────────────┤
│ 24 ticks (17 ms)        │ 16 ms                                   │
├─────────────────────────┼─────────────────────────────────────────┤
│ 36 ticks (26 ms)        │ 4–7 ms                                  │
├─────────────────────────┼─────────────────────────────────────────┤
│ 48 ticks (34 ms)        │ 0, but a little of the old note remains │
├─────────────────────────┼─────────────────────────────────────────┤
│ 60 ticks (43 ms)        │ 0, old note fully released              │
└─────────────────────────┴─────────────────────────────────────────┘

In parts.c that means something like noteOnOff(ppqn * 2 - ppqn / 8, c2) followed by rest(ppqn / 8). The gap is a time, not a tick count, so it needs rescaling if the tempo changes.

Expect the kick to sound noticeably different once fixed: you'll hear the full sweep from the top at full volume for the first time, so the bend range may want retuning.

The same delay should affect any back-to-back notes on a workaround channel, such as ostinato at its default duty of 1 in parts A and B. I didn't render those.

The longer-term fix belongs in sidi: the workaround acts at the note-on, which is too late. It needs to gate the voice off about 34 ms ahead of the next note.

Two smaller things in the song

- Sweep starts 4 ticks late. ramp never emits its starting value, so each note begins at plain C2 for 2.9 ms and then jumps to +33.7 semitones. A new PitchWheelEvent(0, 2, 1) before the ramp in kick() fixes that.
- First note is a click. For the same reason no decay is set until beat 1, so the first note plays with decay 0 and sustain 0.

Files to listen to

- /tmp/claude-1000/s/698536703060/scratchpad/song-current.wav — as it renders now
- /tmp/claude-1000/s/698536703060/scratchpad/song-gap-only.wav — with the 60-tick gap
- /tmp/claude-1000/s/698536703060/scratchpad/song-gap-and-bend.wav — gap plus the sweep starting on the note-on tick

The scripts are alongside them (trace.mts, analyse.py, window.py). I haven't changed anything in the repo; say if you want the gap and the pitch wheel fix applied to BassAndKickTrack.ts.
