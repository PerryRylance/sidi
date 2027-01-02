// NB: A file of its own, importing nothing, so the helper can use the type without its declarations
// picking up Processor's imports (@perry-rylance/midi, which the helper doesn't otherwise need).

/**
 * Whether the file comes round again when it ends: all of it (`true`), or only what starts on or after
 * `from`, in ticks from the start of the file. The loop always runs to the end of the file.
 */
export type Loop = boolean | { from: number };
