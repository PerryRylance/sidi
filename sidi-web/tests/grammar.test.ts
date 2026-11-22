import { test, expect } from 'vitest';

import { FilterResonanceEvent, PulseWidthEvent, ResetEvent } from "../src/Grammar";

test("Grammar sets expected controller type", () => {

    const event = new FilterResonanceEvent();

    expect(event.controller).toEqualValue(71);

});

test("Grammar sets expected channel for oscillator", () => {

    const event = new PulseWidthEvent(0, 1, 0x40);

    expect(event.channel).toEqualValue(1);
    expect(event.value).toEqualValue(0x40);

});

test("Grammar sets expected controller type and a zero value for reset", () => {

    const event = new ResetEvent(0, 2);

    expect(event.controller).toEqualValue(121);
    expect(event.channel).toEqualValue(2);
    expect(event.value).toEqualValue(0);

});
