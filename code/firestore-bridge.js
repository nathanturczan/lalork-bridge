/**
 * Scale Navigator Bridge - Firestore to Ableton
 *
 * Two harmony sources feed one shared applyHarmonyState path:
 *   - Firestore room polling (tempo + harmonic state, REST, public-read)
 *   - Local harmony source: loopback-only HTTP endpoint for the offline
 *     MIDI 2.0 Flex Data chain (PDF2PDF -> Flex Data -> adapter ->
 *     POST http://127.0.0.1:8767/harmony). No internet required.
 *
 * Sends data to Max for direct live.object control of:
 *   - Session tempo
 *   - Scale Awareness (root_note + scale_name)
 *
 * Replaces Scale Awareness Bridge for Firebase-connected workflows.
 * Uses Firestore REST API (no SDK required, public-read documents only).
 */

const maxApi = require('max-api');
const https = require('https');
const http = require('http');   // local harmony source (loopback only)

// Configuration (set via Max messages)
let config = {
    projectId: 'scale-navigator-ensemble',
    roomCode: null,           // slug or document ID
    displayName: null,        // friendly room name (lobby picks); shown in the room field instead of the doc ID
    resolvedDocId: null,      // actual Firestore document ID
    pollInterval: 500,        // ms
    enabled: false
};

// State
let lastBpm = null;
let lastScaleData = null;
let lastScalePcsKey = null;     // dedup: unchanged scaleData with NEW custom pitch classes must re-apply
let lastChordData = null;
let lastChordVoicingKey = null; // dedup: unchanged chordData with a NEW voicing must re-apply
let lastChordBassPc = null;     // dedup: unchanged chord with a NEW slash bass must re-apply
let lastStatus = null;
let pollTimer = null;

// Connection generation: incremented on every connect/disconnect to invalidate stale async callbacks
let connectionGeneration = 0;

// Active harmony source: 'idle' (nothing applies), 'firestore' (room
// polling), 'local' (loopback HTTP updates). Deterministic precedence: the
// most recent explicit action wins — a valid local update pauses Firestore
// polling and invalidates in-flight poll results via connectionGeneration;
// sending a room code / 'connect' switches back to Firestore.
let activeSource = 'idle';

// Emit status to the UI banner only when it changes (poll runs every 500ms)
function setStatus(s) {
    if (s === lastStatus) return;
    lastStatus = s;
    // Re-announce the room on the next successful poll (banner + room field
    // are rebuilt after any disconnect/error/reconnect)
    if (s !== 'connected') lastRoomcode = null;
    maxApi.outlet('status', s);
}

// Emit the effective room code only when it changes; the patch `set`s it into
// the room textedit, so per-poll emission would stomp in-progress typing
let lastRoomcode = null;
function emitRoomcode(code) {
    if (code === lastRoomcode) return;
    lastRoomcode = code;
    maxApi.outlet('roomcode', code);
}

// Harmony state (palette sources for the Stack White instrument)
let currentChordNotes = null;   // voicing of the current chord (pcs feed the Chord palette)
let currentChordRoot = null;    // pitch class (0-11) of the current chord root
let currentExternalBassPc = null; // slash-chord bass pc (0-11), chord-scoped; Root palette override
let currentScalePcs = null;     // pitch classes (0-11) of the current scale

// NoteSource: which palette this instance plays (per-device dropdown)
const NOTE_SOURCES = ['Chord', 'Root', 'Scale'];
let noteSource = 0;             // 0 = chord, 1 = root, 2 = scale

// Active note bookkeeping (Tonalign NoteMapping semantics):
// note-offs are matched by (inputPitch, channel) and retargeted to the
// outputPitch that was actually sounded, even if harmony changed since.
let activeNotes = [];           // [{ inputPitch, outputPitch, velocity, channel }]

// ---------------------------------------------------------------------------
// Scale Navigator → Ableton Scale Mapping
// ---------------------------------------------------------------------------

// Pitch class name to MIDI note number (0-11)
const ROOT_TO_MIDI = {
    'c': 0, 'cs': 1, 'db': 1, 'd': 2, 'ds': 3, 'eb': 3,
    'e': 4, 'fb': 4, 'f': 5, 'fs': 6, 'gb': 6, 'g': 7,
    'gs': 8, 'ab': 8, 'a': 9, 'as': 10, 'bb': 10, 'b': 11
};

// Scale Navigator scale class → Ableton scale name (exact strings required by live.object)
// These are the 7 scale classes from the 57-scale network
const SCALE_CLASS_TO_ABLETON_NAME = {
    'diatonic': 'Major',
    'acoustic': 'Lydian Dominant',    // same root: c_acoustic = C Lydian Dominant (4th mode of G mel. min.)
    'harmonic_minor': 'Harmonic Minor',
    'harmonic_major': 'Harmonic Major',
    'whole_tone': 'Whole Tone',
    'octatonic': 'Half-whole Dim.',   // Ableton's name for octatonic
    'hexatonic': 'Messiaen 3'          // No exact equivalent; hexatonic is a subset of Messiaen 3 at the same root
};

// Scale class → display name shown on the device (Scale Navigator vocabulary)
const SCALE_CLASS_DISPLAY = {
    'diatonic': 'Diatonic',
    'acoustic': 'Acoustic',
    'harmonic_minor': 'Harmonic Minor',
    'harmonic_major': 'Harmonic Major',
    'whole_tone': 'Whole Tone',
    'octatonic': 'Octatonic',
    'hexatonic': 'Hexatonic'
};

// Symmetric scales have no root prefix in scaleData; the transposition number
// implies the root (matches ScaleData.js in the Dashboard)
const SYMMETRIC_SCALE_ROOTS = {
    'whole_tone_1': 0, 'whole_tone_2': 1,
    'octatonic_1': 0, 'octatonic_2': 1, 'octatonic_3': 2,
    'hexatonic_1': 1, 'hexatonic_2': 2, 'hexatonic_3': 3, 'hexatonic_4': 4
};

// Scale class → intervals relative to root (from the Dashboard's ScaleData.js)
const SCALE_CLASS_INTERVALS = {
    'diatonic': [0, 2, 4, 5, 7, 9, 11],
    'acoustic': [0, 2, 4, 6, 7, 9, 10],
    'harmonic_minor': [0, 2, 3, 5, 7, 8, 11],
    'harmonic_major': [0, 2, 4, 5, 7, 8, 11],
    'whole_tone': [0, 2, 4, 6, 8, 10],
    'octatonic': [0, 1, 3, 4, 6, 7, 9, 10],   // half-whole
    'hexatonic': [0, 3, 4, 7, 8, 11]
};

// Root number to name (for display)
const ROOT_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/**
 * Parse scaleData string (e.g., "g_harmonic_minor") into root and class
 * @returns {{ root: number, rootName: string, scaleClass: string, abletonScaleName: string|null }}
 */
function parseScaleData(scaleData) {
    if (!scaleData || typeof scaleData !== 'string') return null;

    const key = scaleData.toLowerCase();
    let root, scaleClass;

    if (SYMMETRIC_SCALE_ROOTS[key] !== undefined) {
        // Symmetric scale: "octatonic_1", "whole_tone_2", "hexatonic_4"
        root = SYMMETRIC_SCALE_ROOTS[key];
        scaleClass = key.replace(/_\d+$/, '');
    } else {
        // Format: "root_scaleclass" e.g., "g_harmonic_minor", "cs_diatonic", "bb_acoustic"
        const underscoreIndex = key.indexOf('_');
        if (underscoreIndex === -1) return null;

        const rootStr = key.substring(0, underscoreIndex);
        scaleClass = key.substring(underscoreIndex + 1);

        root = ROOT_TO_MIDI[rootStr];
        if (root === undefined) {
            maxApi.post(`Unknown root: "${rootStr}"`);
            return null;
        }
    }

    const abletonScaleName = SCALE_CLASS_TO_ABLETON_NAME[scaleClass];
    if (abletonScaleName === undefined) {
        maxApi.post(`Unknown scale class: "${scaleClass}"`);
        return null;
    }

    const rootName = ROOT_NAMES[root];
    return { root, rootName, scaleClass, abletonScaleName };
}

// ---------------------------------------------------------------------------
// Stand-in scale for custom / microtonal room scales
//
// This is the Scale Navigator "12-key rule", mirrored here (inline, like the
// chord DB, so the frozen device needs no loose files). Live's Scale Awareness
// is 12-tone, so a room scale with pitches outside 12-TET (a quarter tone, a
// just interval...) or a custom scale cannot be set directly. Instead the
// bridge sets the STAND-IN: the standard scale formed by the 12 keys that
// carry the scale.
//
//   1. A 12-TET pitch keeps its key.
//   2. Every other pitch takes a key the scale leaves free: the key above or
//      below it. Of the choices, the first whose keys make one of the 57
//      scales wins; the key above is tried first. No neighbour free: the
//      nearest free key. No free key at all: the pitch is left out.
//   3. The result is the keys in use, each key's offset in semitones, and
//      the stand-in: the one of the 57 scales the keys form, if any.
//
// Example: [0, 1.5, 3, 5, 6.5, 8, 10] puts D half-flat on D and G half-flat
// on G (each -0.5); the keys C D Eb F G Ab Bb form E-flat diatonic.
//
// Pinned by the shared test vectors in test/stand-in-scale-test.js. Other
// Scale Navigator tools implement the same rule; change them together.
// ---------------------------------------------------------------------------

// The 7 scale classes as intervals above the root, in the rule's own
// numbering (the shared vectors refer to classes by this index). Only used
// to recognise a set of keys; what gets sent to Live goes through the
// bridge's own tables above (parsedScaleForKeyMask).
const TWELVE_KEY_SCALE_CLASSES = [
    ['acoustic', [0, 2, 4, 6, 7, 9, 10]],
    ['diatonic', [0, 2, 4, 5, 7, 9, 11]],
    ['harmonic_major', [0, 2, 4, 5, 7, 8, 11]],
    ['harmonic_minor', [0, 2, 3, 5, 7, 8, 11]],
    ['octatonic', [0, 1, 3, 4, 6, 7, 9, 10]],
    ['hexatonic', [0, 1, 4, 5, 8, 9]],
    ['whole_tone', [0, 2, 4, 6, 8, 10]]
];

const mod12 = (x) => ((x % 12) + 12) % 12;
const isTwelveTet = (pc) => Math.abs(pc - Math.round(pc)) < 0.01;

/** The first of the 57 scales whose keys are exactly `mask` (bit k = key k, C = 0), or null. */
function knownScaleForMask(mask) {
    for (let cls = 0; cls < TWELVE_KEY_SCALE_CLASSES.length; cls++) {
        for (let root = 0; root < 12; root++) {
            let m = 0;
            for (const iv of TWELVE_KEY_SCALE_CLASSES[cls][1]) m |= 1 << ((root + iv) % 12);
            if (m === mask) return { root, classIndex: cls, scaleClass: TWELVE_KEY_SCALE_CLASSES[cls][0] };
        }
    }
    return null;
}

/**
 * The 12-key projection of a scale (the rule above).
 * @param {number[]} pitchClasses semitones above C, decimals allowed (6.5 = G half-flat)
 * @returns {{ keyMask: number, keyOffsets: number[], keys: {key:number, offset:number, pitch:number}[],
 *             standIn: {root:number, classIndex:number, scaleClass:string}|null, leftOut: number[] }}
 *   keyOffsets[k] is the semitones key k is retuned by (0 for plain); meaningful where bit k of keyMask is set.
 */
function twelveKeyProjection(pitchClasses) {
    const inScale = new Array(12).fill(false);
    const bent = [];
    for (const raw of pitchClasses) {
        const pc = mod12(raw);
        if (isTwelveTet(pc)) inScale[Math.round(pc) % 12] = true;
        else bent.push(pc);
    }
    const options = bent.map((pc) => {
        const up = Math.ceil(pc);
        const down = Math.floor(pc);
        const opts = [];
        if (!inScale[up % 12]) opts.push(up);
        if (!inScale[mod12(down)]) opts.push(down);
        for (let d = 1; d <= 6 && opts.length === 0; d++) {
            if (!inScale[(up + d) % 12]) opts.push(up + d);
            else if (!inScale[mod12(down - d)]) opts.push(down - d);
        }
        return opts;
    });
    let baseMask = 0;
    for (let k = 0; k < 12; k++) if (inScale[k]) baseMask |= 1 << k;

    const chosen = new Array(bent.length).fill(null);
    let best = null;
    const search = (i, mask) => {
        if (i === bent.length) {
            if (best === null) best = chosen.slice();  // the first valid choice, if no scale fits
            return knownScaleForMask(mask) !== null;
        }
        for (const b of options[i]) {
            const key = mod12(b);
            if (mask & (1 << key)) continue;  // two bent pitches never share a key
            chosen[i] = b;
            if (search(i + 1, mask | (1 << key))) {
                best = chosen.slice();
                return true;
            }
        }
        if (options[i].length === 0) {
            chosen[i] = null;
            return search(i + 1, mask);
        }
        return false;
    };
    search(0, baseMask);

    let keyMask = baseMask;
    const keyOffsets = new Array(12).fill(0);
    const leftOut = [];
    bent.forEach((pc, i) => {
        const b = best ? best[i] : null;
        if (b === null || b === undefined) {
            leftOut.push(pc);
            return;
        }
        const key = mod12(b);
        keyMask |= 1 << key;
        keyOffsets[key] = pc - b;  // -0.5 / +0.5, or further on a borrowed key
    });
    const keys = [];
    for (let k = 0; k < 12; k++) {
        if (keyMask & (1 << k)) keys.push({ key: k, offset: keyOffsets[k], pitch: k + keyOffsets[k] });
    }
    return { keyMask, keyOffsets, keys, standIn: knownScaleForMask(keyMask), leftOut };
}

/**
 * The standard scale whose keys are exactly `mask`, in the same shape (and
 * with the same root conventions) as parseScaleData — so a stand-in reaches
 * Live exactly like the equivalent standard room scale would. Null if the
 * keys form none of the 57 scales.
 */
function parsedScaleForKeyMask(mask) {
    const maskOf = (root, intervals) => intervals.reduce((m, iv) => m | (1 << ((root + iv) % 12)), 0);
    const result = (root, scaleClass) => ({
        root, rootName: ROOT_NAMES[root], scaleClass,
        abletonScaleName: SCALE_CLASS_TO_ABLETON_NAME[scaleClass]
    });
    // Symmetric scales: only the roots the room vocabulary uses
    for (const token of Object.keys(SYMMETRIC_SCALE_ROOTS)) {
        const scaleClass = token.replace(/_\d+$/, '');
        const root = SYMMETRIC_SCALE_ROOTS[token];
        if (maskOf(root, SCALE_CLASS_INTERVALS[scaleClass]) === mask) return result(root, scaleClass);
    }
    for (const scaleClass of ['diatonic', 'acoustic', 'harmonic_minor', 'harmonic_major']) {
        for (let root = 0; root < 12; root++) {
            if (maskOf(root, SCALE_CLASS_INTERVALS[scaleClass]) === mask) return result(root, scaleClass);
        }
    }
    return null;
}

/**
 * The room's scaleInfo ({ id, name, root, pitchClasses, isCustom, ... },
 * written alongside scaleData) when the stand-in applies: the scale is custom
 * or has pitches outside 12-TET. Null for a standard scale, a missing or
 * malformed scaleInfo, or a stale one (id != scaleData, same protection as
 * chordInfo) — those keep the plain scaleData path.
 */
function extractStandInSource(doc, scaleData) {
    try {
        const info = doc.fields.scaleInfo.mapValue.fields;
        if (extractFieldValue(info.id) !== scaleData) return null;
        const pitchClasses = info.pitchClasses.arrayValue.values.map(v => extractFieldValue(v));
        if (pitchClasses.length === 0 || pitchClasses.length > 24 ||
            !pitchClasses.every(pc => typeof pc === 'number' && isFinite(pc))) return null;
        const isCustom = extractFieldValue(info.isCustom) === true;
        if (!isCustom && pitchClasses.every(isTwelveTet)) return null;
        const name = extractFieldValue(info.name);
        return { pitchClasses, isCustom, name: typeof name === 'string' && name ? name : scaleData };
    } catch (e) {
        return null;
    }
}

/**
 * Resolve a custom / microtonal scale to its stand-in, in parseScaleData's
 * shape plus { standInFor, bent, leftOut }. Null when the keys form none of
 * the 57 scales (logged here; the caller's dedup makes that once per scale
 * change, not per poll).
 */
function resolveStandInScale(source) {
    const projection = twelveKeyProjection(source.pitchClasses);
    const parsed = projection.standIn ? parsedScaleForKeyMask(projection.keyMask) : null;
    if (!parsed) {
        const keys = projection.keys.map(k => ROOT_NAMES[k.key]).join(' ');
        maxApi.post(`Scale: "${source.name}" [${source.pitchClasses.join(' ')}] has no stand-in ` +
            `(its keys ${keys} form none of the 57 scales) — ` +
            (source.isCustom ? "Live's scale left unchanged" : 'using its scale id instead'));
        return null;
    }
    const cents = (offset) => Math.round(offset * 1000) / 10;
    parsed.standInFor = source.name;
    // Keys that carry a pitch outside 12-TET: [{ key 0-11, cents }]
    parsed.bent = projection.keys
        .filter(k => Math.abs(k.offset) >= 0.01)
        .map(k => ({ key: k.key, cents: cents(k.offset) }));
    parsed.leftOut = projection.leftOut;
    return parsed;
}

// ---------------------------------------------------------------------------
// Chord → MIDI Notes
// ---------------------------------------------------------------------------

// Fallback chord database (chordData id → { v: voicing, r: root pc }).
// Inlined so the frozen device works with no loose files. Regenerate with
// scripts/inline-chord-db.py from chords_no_supersets.json.
const CHORD_DB = {"a_13#9-110":{"v":[55,61,66,69,72],"r":9},"a_13-100":{"v":[55,61,66,71,76],"r":9},"a_13-101":{"v":[55,61,66,71,76,81],"r":9},"a_13-18":{"v":[57,67,73,78],"r":9},"a_13-20":{"v":[45,55,61,66,71],"r":9},"a_13-53":{"v":[57,61,67,71,78],"r":9},"a_13-79":{"v":[61,67,71,78,81],"r":9},"a_13\u266d5(\u266d9)-66":{"v":[57,61,67,70,75,78],"r":9},"a_13\u266d5-106":{"v":[55,61,66,71,75],"r":9},"a_13\u266d5-31":{"v":[57,67,73,75,78],"r":9},"a_13\u266d5-33":{"v":[45,55,61,66,70],"r":9},"a_13\u266d5-61":{"v":[57,61,67,71,75,78],"r":9},"a_13\u266d5-85":{"v":[61,67,71,75,78],"r":9},"a_13\u266d9-108":{"v":[55,61,66,70,76],"r":9},"a_13\u266d9-63":{"v":[57,61,67,70,78],"r":9},"a_13\u266d9-87":{"v":[61,67,70,78,81],"r":9},"a_6-4":{"v":[57,64,73,78],"r":9},"a_6/9-42":{"v":[57,61,66,71,76],"r":9},"a_6/9-5":{"v":[45,52,61,66,71],"r":9},"a_6/9-71":{"v":[61,66,71,76,81],"r":9},"a_7 alt.-91":{"v":[49,55,60,65,70],"r":9},"a_7#5(#9)-111":{"v":[55,61,65,69,72],"r":9},"a_7#5(#9)-36":{"v":[45,55,61,65,72],"r":9},"a_7#5(#9)-69":{"v":[57,61,67,72,77],"r":9},"a_7#5(#9)-90":{"v":[61,67,72,77,81],"r":9},"a_7#5(\u266d9)-34":{"v":[45,55,61,65,70],"r":9},"a_7#5(\u266d9)-64":{"v":[57,61,67,70,77],"r":9},"a_7#5(\u266d9)-88":{"v":[61,67,70,77,81],"r":9},"a_7#5-105":{"v":[55,61,65,69,73],"r":9},"a_7#5-27":{"v":[57,67,73,77],"r":9},"a_7#9-109":{"v":[55,61,64,69,72],"r":9},"a_7#9-35":{"v":[45,55,61,64,72],"r":9},"a_7#9-67":{"v":[57,61,67,72],"r":9},"a_7#9-68":{"v":[57,61,67,72,76],"r":9},"a_7#9-89":{"v":[61,67,72,76,81],"r":9},"a_7-17":{"v":[57,67,73,76],"r":9},"a_7-51":{"v":[57,61,67,76],"r":9},"a_7\u266d5-29":{"v":[57,67,73,75],"r":9},"a_7\u266d9(\u266d5)-65":{"v":[57,61,67,70,75],"r":9},"a_7\u266d9-107":{"v":[55,61,64,70,76],"r":9},"a_7\u266d9-32":{"v":[45,55,61,64,70],"r":9},"a_7\u266d9-62":{"v":[57,61,67,70,76],"r":9},"a_7\u266d9-86":{"v":[61,67,70,76,81],"r":9},"a_9#5(\u266d5)-112":{"v":[55,61,65,71,75],"r":9},"a_9#5-28":{"v":[45,55,61,65,71],"r":9},"a_9#5-59":{"v":[57,61,67,71,77],"r":9},"a_9#5-83":{"v":[61,67,71,77,81],"r":9},"a_9-19":{"v":[45,55,61,64,71],"r":9},"a_9-52":{"v":[57,61,67,71,76],"r":9},"a_9-78":{"v":[61,67,71,76,81],"r":9},"a_9/11-99":{"v":[55,60,64,71,74],"r":9},"a_9\u266d5-30":{"v":[45,55,61,63,71],"r":9},"a_9\u266d5-60":{"v":[57,61,67,71,75],"r":9},"a_9\u266d5-84":{"v":[61,67,71,75,81],"r":9},"a_M7#11-22":{"v":[57,68,73,75],"r":9},"a_M7#11-55":{"v":[57,61,68,71,75],"r":9},"a_M7(add#11)-24":{"v":[45,56,61,63,71],"r":9},"a_M7(add#11/6)-23":{"v":[57,68,73,75,78],"r":9},"a_M7(add#11/6)-56":{"v":[57,61,68,71,75,78],"r":9},"a_M7(add6)-1":{"v":[57,68,73,78],"r":9},"a_M7(add6/9)-3":{"v":[45,56,61,66,71],"r":9},"a_M7-0":{"v":[57,68,73,76],"r":9},"a_M7-39":{"v":[57,61,68,76],"r":9},"a_M9(add6)-41":{"v":[57,61,68,71,78],"r":9},"a_M9(add6)-72":{"v":[61,66,71,76,80],"r":9},"a_M9(add6)-93":{"v":[56,61,66,71,76],"r":9},"a_M9-2":{"v":[45,56,61,64,71],"r":9},"a_M9-40":{"v":[57,61,68,71,76],"r":9},"a_dim-102":{"v":[54,60,63,69,75],"r":9},"a_dim-113":{"v":[54,60,63,69,77],"r":9},"a_dim-21":{"v":[57,66,72,75],"r":9},"a_dim-37":{"v":[57,66,72,77],"r":9},"a_dim-38":{"v":[57,66,72,75,80],"r":9},"a_dim-54":{"v":[57,60,66,75],"r":9},"a_dim-70":{"v":[57,60,66,71,75],"r":9},"a_dim-80":{"v":[60,66,69,75,81],"r":9},"a_dim-92":{"v":[60,66,69,75,80],"r":9},"a_m(Maj7)-10":{"v":[57,68,72,76],"r":9},"a_m(Maj7)-11":{"v":[57,64,72,80],"r":9},"a_m(Maj7)-44":{"v":[57,60,68,76],"r":9},"a_m(add9)(Maj7)-12":{"v":[45,56,60,64,71],"r":9},"a_m(add9)(Maj7)-45":{"v":[57,60,68,71,76],"r":9},"a_m11-16":{"v":[57,67,72,74],"r":9},"a_m11-49":{"v":[57,60,67,71,74],"r":9},"a_m11-50":{"v":[57,62,67,72,76],"r":9},"a_m11-77":{"v":[60,64,67,69,71,74],"r":9},"a_m11-98":{"v":[55,60,64,69,74],"r":9},"a_m11\u266d5-104":{"v":[51,57,62,67,72],"r":9},"a_m6(Maj7)-74":{"v":[60,66,71,76,80],"r":9},"a_m6-6":{"v":[57,66,72,76],"r":9},"a_m6-7":{"v":[57,64,72,78],"r":9},"a_m6/9(Maj7)-95":{"v":[54,60,64,68,71],"r":9},"a_m6/9-43":{"v":[57,60,66,71,76],"r":9},"a_m6/9-73":{"v":[60,66,71,76,81],"r":9},"a_m6/9-8":{"v":[45,52,60,66,71],"r":9},"a_m6/9-9":{"v":[45,54,60,64,71],"r":9},"a_m7-13":{"v":[57,67,72,76],"r":9},"a_m7-14":{"v":[57,67,72,76,81],"r":9},"a_m7-46":{"v":[57,60,67,76],"r":9},"a_m7-47":{"v":[57,60,67,69,76],"r":9},"a_m7-75":{"v":[60,67,69,76,81],"r":9},"a_m7-96":{"v":[55,60,64,69,76],"r":9},"a_m7\u266d5-103":{"v":[51,57,60,67,72],"r":9},"a_m7\u266d5-25":{"v":[57,67,72,75],"r":9},"a_m7\u266d5-26":{"v":[57,67,72,75,81],"r":9},"a_m7\u266d5-57":{"v":[57,60,67,75],"r":9},"a_m7\u266d5-58":{"v":[57,60,67,69,75],"r":9},"a_m7\u266d5-81":{"v":[57,63,67,72,79],"r":9},"a_m9(add6)-94":{"v":[54,60,64,71,76],"r":9},"a_m9-15":{"v":[45,55,60,64,71],"r":9},"a_m9-48":{"v":[57,60,67,71,76],"r":9},"a_m9-76":{"v":[60,67,71,76,81],"r":9},"a_m9-97":{"v":[55,60,64,71,76],"r":9},"a_m\u266d5-82":{"v":[57,63,67,74,79],"r":9},"as_13#9-110":{"v":[56,62,67,70,73],"r":10},"as_13-100":{"v":[56,62,67,72,77],"r":10},"as_13-101":{"v":[56,62,67,72,77,82],"r":10},"as_13-18":{"v":[58,68,74,79],"r":10},"as_13-20":{"v":[46,56,62,67,72],"r":10},"as_13-53":{"v":[58,62,68,72,79],"r":10},"as_13-79":{"v":[50,56,60,67,70],"r":10},"as_13\u266d5(\u266d9)-66":{"v":[58,62,68,71,76,79],"r":10},"as_13\u266d5-106":{"v":[56,62,67,72,76],"r":10},"as_13\u266d5-31":{"v":[58,68,74,76,79],"r":10},"as_13\u266d5-33":{"v":[46,56,62,67,71],"r":10},"as_13\u266d5-61":{"v":[58,62,68,72,76,79],"r":10},"as_13\u266d5-85":{"v":[62,68,72,76,79],"r":10},"as_13\u266d9-108":{"v":[56,62,67,71,77],"r":10},"as_13\u266d9-63":{"v":[58,62,68,71,79],"r":10},"as_13\u266d9-87":{"v":[50,56,59,67,70],"r":10},"as_6-4":{"v":[58,65,74,79],"r":10},"as_6/9-42":{"v":[58,62,67,72,77],"r":10},"as_6/9-5":{"v":[46,53,62,67,72],"r":10},"as_6/9-71":{"v":[50,55,60,65,70],"r":10},"as_7 alt.-91":{"v":[50,56,61,66,71],"r":10},"as_7#5(#9)-111":{"v":[56,62,66,70,73],"r":10},"as_7#5(#9)-36":{"v":[46,56,62,66,73],"r":10},"as_7#5(#9)-69":{"v":[58,62,68,73,78],"r":10},"as_7#5(#9)-90":{"v":[50,56,61,66,70],"r":10},"as_7#5(\u266d9)-34":{"v":[46,56,62,66,71],"r":10},"as_7#5(\u266d9)-64":{"v":[58,62,68,71,78],"r":10},"as_7#5(\u266d9)-88":{"v":[50,56,59,66,70],"r":10},"as_7#5-105":{"v":[56,62,66,70,74],"r":10},"as_7#5-27":{"v":[58,68,74,78],"r":10},"as_7#9-109":{"v":[56,62,65,70,73],"r":10},"as_7#9-35":{"v":[46,56,62,65,73],"r":10},"as_7#9-67":{"v":[58,62,68,73],"r":10},"as_7#9-68":{"v":[58,62,68,73,77],"r":10},"as_7#9-89":{"v":[50,56,61,65,70],"r":10},"as_7-17":{"v":[58,68,74,77],"r":10},"as_7-51":{"v":[58,62,68,77],"r":10},"as_7\u266d5-29":{"v":[58,68,74,76],"r":10},"as_7\u266d9(\u266d5)-65":{"v":[58,62,68,71,76],"r":10},"as_7\u266d9-107":{"v":[56,62,65,71,77],"r":10},"as_7\u266d9-32":{"v":[46,56,62,65,71],"r":10},"as_7\u266d9-62":{"v":[58,62,68,71,77],"r":10},"as_7\u266d9-86":{"v":[50,56,59,65,70],"r":10},"as_9#5(\u266d5)-112":{"v":[56,62,66,72,76],"r":10},"as_9#5-28":{"v":[46,56,62,66,72],"r":10},"as_9#5-59":{"v":[58,62,68,72,78],"r":10},"as_9#5-83":{"v":[50,56,60,66,70],"r":10},"as_9-19":{"v":[46,56,62,65,72],"r":10},"as_9-52":{"v":[58,62,68,72,77],"r":10},"as_9-78":{"v":[50,56,60,65,70],"r":10},"as_9/11-99":{"v":[56,61,65,72,75],"r":10},"as_9\u266d5-30":{"v":[46,56,62,64,72],"r":10},"as_9\u266d5-60":{"v":[58,62,68,72,76],"r":10},"as_9\u266d5-84":{"v":[50,56,60,64,70],"r":10},"as_M7#11-22":{"v":[58,69,74,76],"r":10},"as_M7#11-55":{"v":[58,62,69,72,76],"r":10},"as_M7(add#11)-24":{"v":[46,57,62,64,72],"r":10},"as_M7(add#11/6)-23":{"v":[58,69,74,76,79],"r":10},"as_M7(add#11/6)-56":{"v":[58,62,69,72,76,79],"r":10},"as_M7(add6)-1":{"v":[58,69,74,79],"r":10},"as_M7(add6/9)-3":{"v":[46,57,62,67,72],"r":10},"as_M7-0":{"v":[58,69,74,77],"r":10},"as_M7-39":{"v":[58,62,69,77],"r":10},"as_M9(add6)-41":{"v":[58,62,69,72,79],"r":10},"as_M9(add6)-72":{"v":[62,67,72,77,81],"r":10},"as_M9(add6)-93":{"v":[57,62,67,72,77],"r":10},"as_M9-2":{"v":[46,57,62,65,72],"r":10},"as_M9-40":{"v":[58,62,69,72,77],"r":10},"as_dim-102":{"v":[55,61,64,70,76],"r":10},"as_dim-113":{"v":[55,61,64,70,78],"r":10},"as_dim-21":{"v":[58,67,73,76],"r":10},"as_dim-37":{"v":[58,67,73,78],"r":10},"as_dim-38":{"v":[58,67,73,76,81],"r":10},"as_dim-54":{"v":[58,61,67,76],"r":10},"as_dim-70":{"v":[58,61,67,72,76],"r":10},"as_dim-80":{"v":[49,55,58,64,70],"r":10},"as_dim-92":{"v":[61,67,70,76,81],"r":10},"as_m(Maj7)-10":{"v":[58,69,73,77],"r":10},"as_m(Maj7)-11":{"v":[58,65,73,81],"r":10},"as_m(Maj7)-44":{"v":[58,61,69,77],"r":10},"as_m(add9)(Maj7)-12":{"v":[46,57,61,65,72],"r":10},"as_m(add9)(Maj7)-45":{"v":[58,61,69,72,77],"r":10},"as_m11-16":{"v":[58,68,73,75],"r":10},"as_m11-49":{"v":[58,61,68,72,75],"r":10},"as_m11-50":{"v":[58,63,68,73,77],"r":10},"as_m11-77":{"v":[61,65,68,70,72,75],"r":10},"as_m11-98":{"v":[56,61,65,70,75],"r":10},"as_m11\u266d5-104":{"v":[52,58,63,68,73],"r":10},"as_m6(Maj7)-74":{"v":[61,67,72,77,81],"r":10},"as_m6-6":{"v":[58,67,73,77],"r":10},"as_m6-7":{"v":[58,65,73,79],"r":10},"as_m6/9(Maj7)-95":{"v":[55,61,65,69,72],"r":10},"as_m6/9-43":{"v":[58,61,67,72,77],"r":10},"as_m6/9-73":{"v":[49,55,60,65,70],"r":10},"as_m6/9-8":{"v":[46,53,61,67,72],"r":10},"as_m6/9-9":{"v":[46,55,61,65,72],"r":10},"as_m7-13":{"v":[58,68,73,77],"r":10},"as_m7-14":{"v":[46,56,61,65,70],"r":10},"as_m7-46":{"v":[58,61,68,77],"r":10},"as_m7-47":{"v":[58,61,68,70,77],"r":10},"as_m7-75":{"v":[49,56,58,65,70],"r":10},"as_m7-96":{"v":[56,61,65,70,77],"r":10},"as_m7\u266d5-103":{"v":[52,58,61,68,73],"r":10},"as_m7\u266d5-25":{"v":[58,68,73,76],"r":10},"as_m7\u266d5-26":{"v":[46,56,61,64,70],"r":10},"as_m7\u266d5-57":{"v":[58,61,68,76],"r":10},"as_m7\u266d5-58":{"v":[58,61,68,70,76],"r":10},"as_m7\u266d5-81":{"v":[58,64,68,73,80],"r":10},"as_m9(add6)-94":{"v":[55,61,65,72,77],"r":10},"as_m9-15":{"v":[46,56,61,65,72],"r":10},"as_m9-48":{"v":[58,61,68,72,77],"r":10},"as_m9-76":{"v":[49,56,60,65,70],"r":10},"as_m9-97":{"v":[56,61,65,72,77],"r":10},"as_m\u266d5-82":{"v":[58,64,68,75,80],"r":10},"b_13#9-110":{"v":[57,63,68,71,74],"r":11},"b_13-100":{"v":[57,63,68,73,78],"r":11},"b_13-101":{"v":[45,51,56,61,66,71],"r":11},"b_13-18":{"v":[59,69,75,80],"r":11},"b_13-20":{"v":[47,57,63,68,73],"r":11},"b_13-53":{"v":[59,63,69,73,80],"r":11},"b_13-79":{"v":[51,57,61,68,71],"r":11},"b_13\u266d5(\u266d9)-66":{"v":[59,63,69,72,77,80],"r":11},"b_13\u266d5-106":{"v":[57,63,68,73,77],"r":11},"b_13\u266d5-31":{"v":[59,69,75,77,80],"r":11},"b_13\u266d5-33":{"v":[47,57,63,68,72],"r":11},"b_13\u266d5-61":{"v":[59,63,69,73,77,80],"r":11},"b_13\u266d5-85":{"v":[63,69,73,77,80],"r":11},"b_13\u266d9-108":{"v":[57,63,68,72,78],"r":11},"b_13\u266d9-63":{"v":[59,63,69,72,80],"r":11},"b_13\u266d9-87":{"v":[51,57,60,68,71],"r":11},"b_6-4":{"v":[59,66,75,80],"r":11},"b_6/9-42":{"v":[59,63,68,73,78],"r":11},"b_6/9-5":{"v":[47,54,63,68,73],"r":11},"b_6/9-71":{"v":[51,56,61,66,71],"r":11},"b_7 alt.-91":{"v":[51,57,62,67,72],"r":11},"b_7#5(#9)-111":{"v":[57,63,67,71,74],"r":11},"b_7#5(#9)-36":{"v":[47,57,63,67,74],"r":11},"b_7#5(#9)-69":{"v":[59,63,69,74,79],"r":11},"b_7#5(#9)-90":{"v":[51,57,62,67,71],"r":11},"b_7#5(\u266d9)-34":{"v":[47,57,63,67,72],"r":11},"b_7#5(\u266d9)-64":{"v":[59,63,69,72,79],"r":11},"b_7#5(\u266d9)-88":{"v":[51,57,60,67,71],"r":11},"b_7#5-105":{"v":[57,63,67,71,75],"r":11},"b_7#5-27":{"v":[59,69,75,79],"r":11},"b_7#9-109":{"v":[57,63,66,71,74],"r":11},"b_7#9-35":{"v":[47,57,63,66,74],"r":11},"b_7#9-67":{"v":[59,63,69,74],"r":11},"b_7#9-68":{"v":[59,63,69,74,78],"r":11},"b_7#9-89":{"v":[51,57,62,66,71],"r":11},"b_7-17":{"v":[59,69,75,78],"r":11},"b_7-51":{"v":[59,63,69,78],"r":11},"b_7\u266d5-29":{"v":[59,69,75,77],"r":11},"b_7\u266d9(\u266d5)-65":{"v":[59,63,69,72,77],"r":11},"b_7\u266d9-107":{"v":[57,63,66,72,78],"r":11},"b_7\u266d9-32":{"v":[47,57,63,66,72],"r":11},"b_7\u266d9-62":{"v":[59,63,69,72,78],"r":11},"b_7\u266d9-86":{"v":[51,57,60,66,71],"r":11},"b_9#5(\u266d5)-112":{"v":[57,63,67,73,77],"r":11},"b_9#5-28":{"v":[47,57,63,67,73],"r":11},"b_9#5-59":{"v":[59,63,69,73,79],"r":11},"b_9#5-83":{"v":[51,57,61,67,71],"r":11},"b_9-19":{"v":[47,57,63,66,73],"r":11},"b_9-52":{"v":[59,63,69,73,78],"r":11},"b_9-78":{"v":[51,57,61,66,71],"r":11},"b_9/11-99":{"v":[57,62,66,73,76],"r":11},"b_9\u266d5-30":{"v":[47,57,63,65,73],"r":11},"b_9\u266d5-60":{"v":[59,63,69,73,77],"r":11},"b_9\u266d5-84":{"v":[51,57,61,65,71],"r":11},"b_M7#11-22":{"v":[59,70,75,77],"r":11},"b_M7#11-55":{"v":[59,63,70,73,77],"r":11},"b_M7(add#11)-24":{"v":[47,58,63,65,73],"r":11},"b_M7(add#11/6)-23":{"v":[59,70,75,77,80],"r":11},"b_M7(add#11/6)-56":{"v":[59,63,70,73,77,80],"r":11},"b_M7(add6)-1":{"v":[59,70,75,80],"r":11},"b_M7(add6/9)-3":{"v":[47,58,63,68,73],"r":11},"b_M7-0":{"v":[59,70,75,78],"r":11},"b_M7-39":{"v":[59,63,70,78],"r":11},"b_M9(add6)-41":{"v":[59,63,70,73,80],"r":11},"b_M9(add6)-72":{"v":[51,56,61,66,70],"r":11},"b_M9(add6)-93":{"v":[58,63,68,73,78],"r":11},"b_M9-2":{"v":[47,58,63,66,73],"r":11},"b_M9-40":{"v":[59,63,70,73,78],"r":11},"b_dim-102":{"v":[56,62,65,71,77],"r":11},"b_dim-113":{"v":[56,62,65,71,79],"r":11},"b_dim-21":{"v":[59,68,74,77],"r":11},"b_dim-37":{"v":[59,68,74,79],"r":11},"b_dim-38":{"v":[47,56,62,65,70],"r":11},"b_dim-54":{"v":[59,62,68,77],"r":11},"b_dim-70":{"v":[59,62,68,73,77],"r":11},"b_dim-80":{"v":[50,56,59,65,71],"r":11},"b_dim-92":{"v":[50,56,59,65,70],"r":11},"b_m(Maj7)-10":{"v":[59,70,74,78],"r":11},"b_m(Maj7)-11":{"v":[47,54,62,70],"r":11},"b_m(Maj7)-44":{"v":[59,62,70,78],"r":11},"b_m(add9)(Maj7)-12":{"v":[47,58,62,66,73],"r":11},"b_m(add9)(Maj7)-45":{"v":[59,62,70,73,78],"r":11},"b_m11-16":{"v":[59,69,74,76],"r":11},"b_m11-49":{"v":[59,62,69,73,76],"r":11},"b_m11-50":{"v":[59,64,69,74,78],"r":11},"b_m11-77":{"v":[62,66,69,71,73,76],"r":11},"b_m11-98":{"v":[57,62,66,71,76],"r":11},"b_m11\u266d5-104":{"v":[53,59,64,69,74],"r":11},"b_m6(Maj7)-74":{"v":[50,56,61,66,70],"r":11},"b_m6-6":{"v":[59,68,74,78],"r":11},"b_m6-7":{"v":[59,66,74,80],"r":11},"b_m6/9(Maj7)-95":{"v":[56,62,66,70,73],"r":11},"b_m6/9-43":{"v":[59,62,68,73,78],"r":11},"b_m6/9-73":{"v":[50,56,61,66,71],"r":11},"b_m6/9-8":{"v":[47,54,62,68,73],"r":11},"b_m6/9-9":{"v":[47,56,62,66,73],"r":11},"b_m7-13":{"v":[59,69,74,78],"r":11},"b_m7-14":{"v":[47,57,62,66,71],"r":11},"b_m7-46":{"v":[59,62,69,78],"r":11},"b_m7-47":{"v":[59,62,69,71,78],"r":11},"b_m7-75":{"v":[50,57,59,66,71],"r":11},"b_m7-96":{"v":[57,62,66,71,78],"r":11},"b_m7\u266d5-103":{"v":[53,59,62,69,74],"r":11},"b_m7\u266d5-25":{"v":[59,69,74,77],"r":11},"b_m7\u266d5-26":{"v":[47,57,62,65,71],"r":11},"b_m7\u266d5-57":{"v":[59,62,69,77],"r":11},"b_m7\u266d5-58":{"v":[59,62,69,71,77],"r":11},"b_m7\u266d5-81":{"v":[59,65,69,74,81],"r":11},"b_m9(add6)-94":{"v":[56,62,66,73,78],"r":11},"b_m9-15":{"v":[47,57,62,66,73],"r":11},"b_m9-48":{"v":[59,62,69,73,78],"r":11},"b_m9-76":{"v":[50,57,61,66,71],"r":11},"b_m9-97":{"v":[57,62,66,73,78],"r":11},"b_m\u266d5-82":{"v":[59,65,69,76,81],"r":11},"c_13#9-110":{"v":[58,64,69,72,75],"r":0},"c_13-100":{"v":[58,64,69,74,79],"r":0},"c_13-101":{"v":[46,52,57,62,67,72],"r":0},"c_13-18":{"v":[48,58,64,69],"r":0},"c_13-20":{"v":[48,58,64,69,74],"r":0},"c_13-53":{"v":[48,52,58,62,69],"r":0},"c_13-79":{"v":[52,58,62,69,72],"r":0},"c_13\u266d5(\u266d9)-66":{"v":[48,52,58,61,66,69],"r":0},"c_13\u266d5-106":{"v":[58,64,69,74,78],"r":0},"c_13\u266d5-31":{"v":[48,58,64,66,69],"r":0},"c_13\u266d5-33":{"v":[48,58,64,69,73],"r":0},"c_13\u266d5-61":{"v":[48,52,58,62,66,69],"r":0},"c_13\u266d5-85":{"v":[52,58,62,66,69],"r":0},"c_13\u266d9-108":{"v":[58,64,69,73,79],"r":0},"c_13\u266d9-63":{"v":[48,52,58,61,69],"r":0},"c_13\u266d9-87":{"v":[52,58,61,69,72],"r":0},"c_6-4":{"v":[48,55,64,69],"r":0},"c_6/9-42":{"v":[48,52,57,62,67],"r":0},"c_6/9-5":{"v":[48,55,64,69,74],"r":0},"c_6/9-71":{"v":[52,57,62,67,72],"r":0},"c_7 alt.-91":{"v":[52,58,63,68,73],"r":0},"c_7#5(#9)-111":{"v":[58,64,68,72,75],"r":0},"c_7#5(#9)-36":{"v":[48,58,64,68,75],"r":0},"c_7#5(#9)-69":{"v":[48,52,58,63,68],"r":0},"c_7#5(#9)-90":{"v":[52,58,63,68,72],"r":0},"c_7#5(\u266d9)-34":{"v":[48,58,64,68,73],"r":0},"c_7#5(\u266d9)-64":{"v":[48,52,58,61,68],"r":0},"c_7#5(\u266d9)-88":{"v":[52,58,61,68,72],"r":0},"c_7#5-105":{"v":[58,64,68,72,76],"r":0},"c_7#5-27":{"v":[48,58,64,68],"r":0},"c_7#9-109":{"v":[58,64,67,72,75],"r":0},"c_7#9-35":{"v":[48,58,64,67,75],"r":0},"c_7#9-67":{"v":[48,52,58,63],"r":0},"c_7#9-68":{"v":[48,52,58,63,67],"r":0},"c_7#9-89":{"v":[52,58,63,67,72],"r":0},"c_7-17":{"v":[48,58,64,67],"r":0},"c_7-51":{"v":[48,52,58,67],"r":0},"c_7\u266d5-29":{"v":[48,58,64,66],"r":0},"c_7\u266d9(\u266d5)-65":{"v":[48,52,58,61,66],"r":0},"c_7\u266d9-107":{"v":[58,64,67,73,79],"r":0},"c_7\u266d9-32":{"v":[48,58,64,67,73],"r":0},"c_7\u266d9-62":{"v":[48,52,58,61,67],"r":0},"c_7\u266d9-86":{"v":[52,58,61,67,72],"r":0},"c_9#5(\u266d5)-112":{"v":[58,64,68,74,78],"r":0},"c_9#5-28":{"v":[48,58,64,68,74],"r":0},"c_9#5-59":{"v":[48,52,58,62,68],"r":0},"c_9#5-83":{"v":[52,58,62,68,72],"r":0},"c_9-19":{"v":[48,58,64,67,74],"r":0},"c_9-52":{"v":[48,52,58,62,67],"r":0},"c_9-78":{"v":[52,58,62,67,72],"r":0},"c_9/11-99":{"v":[58,63,67,74,77],"r":0},"c_9\u266d5-30":{"v":[48,58,64,66,74],"r":0},"c_9\u266d5-60":{"v":[48,52,58,62,66],"r":0},"c_9\u266d5-84":{"v":[52,58,62,66,72],"r":0},"c_M7#11-22":{"v":[48,59,64,66],"r":0},"c_M7#11-55":{"v":[48,52,59,62,66],"r":0},"c_M7(add#11)-24":{"v":[48,59,64,66,74],"r":0},"c_M7(add#11/6)-23":{"v":[48,59,64,66,69],"r":0},"c_M7(add#11/6)-56":{"v":[48,52,59,62,66,69],"r":0},"c_M7(add6)-1":{"v":[48,59,64,69],"r":0},"c_M7(add6/9)-3":{"v":[48,59,64,69,74],"r":0},"c_M7-0":{"v":[48,59,64,67],"r":0},"c_M7-39":{"v":[48,52,59,67],"r":0},"c_M9(add6)-41":{"v":[48,52,59,62,69],"r":0},"c_M9(add6)-72":{"v":[52,57,62,67,71],"r":0},"c_M9(add6)-93":{"v":[59,64,69,74,79],"r":0},"c_M9-2":{"v":[48,59,64,67,74],"r":0},"c_M9-40":{"v":[48,52,59,62,67],"r":0},"c_dim-102":{"v":[57,63,66,72,78],"r":0},"c_dim-113":{"v":[57,63,66,72,80],"r":0},"c_dim-21":{"v":[48,57,63,66],"r":0},"c_dim-37":{"v":[48,57,63,68],"r":0},"c_dim-38":{"v":[48,57,63,66,71],"r":0},"c_dim-54":{"v":[48,51,57,66],"r":0},"c_dim-70":{"v":[48,51,57,62,66],"r":0},"c_dim-80":{"v":[51,57,60,66,72],"r":0},"c_dim-92":{"v":[51,57,60,66,71],"r":0},"c_m(Maj7)-10":{"v":[48,59,63,67],"r":0},"c_m(Maj7)-11":{"v":[48,55,63,71],"r":0},"c_m(Maj7)-44":{"v":[48,51,59,67],"r":0},"c_m(add9)(Maj7)-12":{"v":[48,59,63,67,74],"r":0},"c_m(add9)(Maj7)-45":{"v":[48,51,59,62,67],"r":0},"c_m11-16":{"v":[48,58,63,65],"r":0},"c_m11-49":{"v":[48,51,58,62,65],"r":0},"c_m11-50":{"v":[48,53,58,63,67],"r":0},"c_m11-77":{"v":[51,55,58,60,62,65],"r":0},"c_m11-98":{"v":[58,63,67,72,77],"r":0},"c_m11\u266d5-104":{"v":[54,60,65,70,75],"r":0},"c_m6(Maj7)-74":{"v":[51,57,62,67,71],"r":0},"c_m6-6":{"v":[48,57,63,67],"r":0},"c_m6-7":{"v":[48,55,63,69],"r":0},"c_m6/9(Maj7)-95":{"v":[57,63,67,71,74],"r":0},"c_m6/9-43":{"v":[48,51,57,62,67],"r":0},"c_m6/9-73":{"v":[51,57,62,67,72],"r":0},"c_m6/9-8":{"v":[48,55,63,69,74],"r":0},"c_m6/9-9":{"v":[48,57,63,67,74],"r":0},"c_m7-13":{"v":[48,58,63,67],"r":0},"c_m7-14":{"v":[48,58,63,67,72],"r":0},"c_m7-46":{"v":[48,51,58,67],"r":0},"c_m7-47":{"v":[48,51,58,60,67],"r":0},"c_m7-75":{"v":[51,58,60,67,72],"r":0},"c_m7-96":{"v":[58,63,67,72,79],"r":0},"c_m7\u266d5-103":{"v":[54,60,63,70,75],"r":0},"c_m7\u266d5-25":{"v":[48,58,63,66],"r":0},"c_m7\u266d5-26":{"v":[48,58,63,66,72],"r":0},"c_m7\u266d5-57":{"v":[48,51,58,66],"r":0},"c_m7\u266d5-58":{"v":[48,51,58,60,66],"r":0},"c_m7\u266d5-81":{"v":[48,54,58,63,70],"r":0},"c_m9(add6)-94":{"v":[57,63,67,74,79],"r":0},"c_m9-15":{"v":[48,58,63,67,74],"r":0},"c_m9-48":{"v":[48,51,58,62,67],"r":0},"c_m9-76":{"v":[51,58,62,67,72],"r":0},"c_m9-97":{"v":[58,63,67,74,79],"r":0},"c_m\u266d5-82":{"v":[48,54,58,65,70],"r":0},"cs_13#9-110":{"v":[59,65,70,73,76],"r":1},"cs_13-100":{"v":[59,65,70,75,80],"r":1},"cs_13-101":{"v":[47,53,58,63,68,73],"r":1},"cs_13-18":{"v":[49,59,65,70],"r":1},"cs_13-20":{"v":[49,59,65,70,75],"r":1},"cs_13-53":{"v":[49,53,59,63,70],"r":1},"cs_13-79":{"v":[53,59,63,70,73],"r":1},"cs_13\u266d5(\u266d9)-66":{"v":[49,53,59,62,67,70],"r":1},"cs_13\u266d5-106":{"v":[59,65,70,75,79],"r":1},"cs_13\u266d5-31":{"v":[49,59,65,67,70],"r":1},"cs_13\u266d5-33":{"v":[49,59,65,70,74],"r":1},"cs_13\u266d5-61":{"v":[49,53,59,63,67,70],"r":1},"cs_13\u266d5-85":{"v":[53,59,63,67,70],"r":1},"cs_13\u266d9-108":{"v":[59,65,70,74,80],"r":1},"cs_13\u266d9-63":{"v":[49,53,59,62,70],"r":1},"cs_13\u266d9-87":{"v":[53,59,62,70,73],"r":1},"cs_6-4":{"v":[49,56,65,70],"r":1},"cs_6/9-42":{"v":[49,53,58,63,68],"r":1},"cs_6/9-5":{"v":[49,56,65,70,75],"r":1},"cs_6/9-71":{"v":[53,58,63,68,73],"r":1},"cs_7 alt.-91":{"v":[53,59,64,69,74],"r":1},"cs_7#5(#9)-111":{"v":[59,65,69,73,76],"r":1},"cs_7#5(#9)-36":{"v":[49,59,65,69,76],"r":1},"cs_7#5(#9)-69":{"v":[49,53,59,64,69],"r":1},"cs_7#5(#9)-90":{"v":[53,59,64,69,73],"r":1},"cs_7#5(\u266d9)-34":{"v":[49,59,65,69,74],"r":1},"cs_7#5(\u266d9)-64":{"v":[49,53,59,62,69],"r":1},"cs_7#5(\u266d9)-88":{"v":[53,59,62,69,73],"r":1},"cs_7#5-105":{"v":[59,65,69,73,77],"r":1},"cs_7#5-27":{"v":[49,59,65,69],"r":1},"cs_7#9-109":{"v":[59,65,68,73,76],"r":1},"cs_7#9-35":{"v":[49,59,65,68,76],"r":1},"cs_7#9-67":{"v":[49,53,59,64],"r":1},"cs_7#9-68":{"v":[49,53,59,64,68],"r":1},"cs_7#9-89":{"v":[53,59,64,68,73],"r":1},"cs_7-17":{"v":[49,59,65,68],"r":1},"cs_7-51":{"v":[49,53,59,68],"r":1},"cs_7\u266d5-29":{"v":[49,59,65,67],"r":1},"cs_7\u266d9(\u266d5)-65":{"v":[49,53,59,62,67],"r":1},"cs_7\u266d9-107":{"v":[59,65,68,74,80],"r":1},"cs_7\u266d9-32":{"v":[49,59,65,68,74],"r":1},"cs_7\u266d9-62":{"v":[49,53,59,62,68],"r":1},"cs_7\u266d9-86":{"v":[53,59,62,68,73],"r":1},"cs_9#5(\u266d5)-112":{"v":[59,65,69,75,79],"r":1},"cs_9#5-28":{"v":[49,59,65,69,75],"r":1},"cs_9#5-59":{"v":[49,53,59,63,69],"r":1},"cs_9#5-83":{"v":[53,59,63,69,73],"r":1},"cs_9-19":{"v":[49,59,65,68,75],"r":1},"cs_9-52":{"v":[49,53,59,63,68],"r":1},"cs_9-78":{"v":[53,59,63,68,73],"r":1},"cs_9/11-99":{"v":[59,64,68,75,78],"r":1},"cs_9\u266d5-30":{"v":[49,59,65,67,75],"r":1},"cs_9\u266d5-60":{"v":[49,53,59,63,67],"r":1},"cs_9\u266d5-84":{"v":[53,59,63,67,73],"r":1},"cs_M7#11-22":{"v":[49,60,65,67],"r":1},"cs_M7#11-55":{"v":[49,53,60,63,67],"r":1},"cs_M7(add#11)-24":{"v":[49,60,65,67,75],"r":1},"cs_M7(add#11/6)-23":{"v":[49,60,65,67,70],"r":1},"cs_M7(add#11/6)-56":{"v":[49,53,60,63,67,70],"r":1},"cs_M7(add6)-1":{"v":[49,60,65,70],"r":1},"cs_M7(add6/9)-3":{"v":[49,60,65,70,75],"r":1},"cs_M7-0":{"v":[49,60,65,68],"r":1},"cs_M7-39":{"v":[49,53,60,68],"r":1},"cs_M9(add6)-41":{"v":[49,53,60,63,70],"r":1},"cs_M9(add6)-72":{"v":[53,58,63,68,72],"r":1},"cs_M9(add6)-93":{"v":[60,65,70,75,80],"r":1},"cs_M9-2":{"v":[49,60,65,68,75],"r":1},"cs_M9-40":{"v":[49,53,60,63,68],"r":1},"cs_dim-102":{"v":[58,64,67,73,79],"r":1},"cs_dim-113":{"v":[58,64,67,73,81],"r":1},"cs_dim-21":{"v":[49,58,64,67],"r":1},"cs_dim-37":{"v":[49,58,64,69],"r":1},"cs_dim-38":{"v":[49,58,64,67,72],"r":1},"cs_dim-54":{"v":[49,52,58,67],"r":1},"cs_dim-70":{"v":[49,52,58,63,67],"r":1},"cs_dim-80":{"v":[52,58,61,67,73],"r":1},"cs_dim-92":{"v":[52,58,61,67,72],"r":1},"cs_m(Maj7)-10":{"v":[49,60,64,68],"r":1},"cs_m(Maj7)-11":{"v":[49,56,64,72],"r":1},"cs_m(Maj7)-44":{"v":[49,52,60,68],"r":1},"cs_m(add9)(Maj7)-12":{"v":[49,60,64,68,75],"r":1},"cs_m(add9)(Maj7)-45":{"v":[49,52,60,63,68],"r":1},"cs_m11-16":{"v":[49,59,64,66],"r":1},"cs_m11-49":{"v":[49,52,59,63,66],"r":1},"cs_m11-50":{"v":[49,54,59,64,68],"r":1},"cs_m11-77":{"v":[52,56,59,61,63,66],"r":1},"cs_m11-98":{"v":[59,64,68,73,78],"r":1},"cs_m11\u266d5-104":{"v":[55,61,66,71,76],"r":1},"cs_m6(Maj7)-74":{"v":[52,58,63,68,72],"r":1},"cs_m6-6":{"v":[49,58,64,68],"r":1},"cs_m6-7":{"v":[49,56,64,70],"r":1},"cs_m6/9(Maj7)-95":{"v":[58,64,68,72,75],"r":1},"cs_m6/9-43":{"v":[49,52,58,63,68],"r":1},"cs_m6/9-73":{"v":[52,58,63,68,73],"r":1},"cs_m6/9-8":{"v":[49,56,64,70,75],"r":1},"cs_m6/9-9":{"v":[49,58,64,68,75],"r":1},"cs_m7-13":{"v":[49,59,64,68],"r":1},"cs_m7-14":{"v":[49,59,64,68,73],"r":1},"cs_m7-46":{"v":[49,52,59,68],"r":1},"cs_m7-47":{"v":[49,52,59,61,68],"r":1},"cs_m7-75":{"v":[52,59,61,68,73],"r":1},"cs_m7-96":{"v":[59,64,68,73,80],"r":1},"cs_m7\u266d5-103":{"v":[55,61,64,71,76],"r":1},"cs_m7\u266d5-25":{"v":[49,59,64,67],"r":1},"cs_m7\u266d5-26":{"v":[49,59,64,67,73],"r":1},"cs_m7\u266d5-57":{"v":[49,52,59,67],"r":1},"cs_m7\u266d5-58":{"v":[49,52,59,61,67],"r":1},"cs_m7\u266d5-81":{"v":[49,55,59,64,71],"r":1},"cs_m9(add6)-94":{"v":[58,64,68,75,80],"r":1},"cs_m9-15":{"v":[49,59,64,68,75],"r":1},"cs_m9-48":{"v":[49,52,59,63,68],"r":1},"cs_m9-76":{"v":[52,59,63,68,73],"r":1},"cs_m9-97":{"v":[59,64,68,75,80],"r":1},"cs_m\u266d5-82":{"v":[49,55,59,66,71],"r":1},"d_13#9-110":{"v":[60,66,71,74,77],"r":2},"d_13-100":{"v":[60,66,71,76,81],"r":2},"d_13-101":{"v":[48,54,59,64,69,74],"r":2},"d_13-18":{"v":[50,60,66,71],"r":2},"d_13-20":{"v":[50,60,66,71,76],"r":2},"d_13-53":{"v":[50,54,60,64,71],"r":2},"d_13-79":{"v":[54,60,64,71,74],"r":2},"d_13\u266d5(\u266d9)-66":{"v":[50,54,60,63,68,71],"r":2},"d_13\u266d5-106":{"v":[60,66,71,76,80],"r":2},"d_13\u266d5-31":{"v":[50,60,66,68,71],"r":2},"d_13\u266d5-33":{"v":[50,60,66,71,75],"r":2},"d_13\u266d5-61":{"v":[50,54,60,64,68,71],"r":2},"d_13\u266d5-85":{"v":[54,60,64,68,71],"r":2},"d_13\u266d9-108":{"v":[60,66,71,75,81],"r":2},"d_13\u266d9-63":{"v":[50,54,60,63,71],"r":2},"d_13\u266d9-87":{"v":[54,60,63,71,74],"r":2},"d_6-4":{"v":[50,57,66,71],"r":2},"d_6/9-42":{"v":[50,54,59,64,69],"r":2},"d_6/9-5":{"v":[50,57,66,71,76],"r":2},"d_6/9-71":{"v":[54,59,64,69,74],"r":2},"d_7 alt.-91":{"v":[54,60,65,70,75],"r":2},"d_7#5(#9)-111":{"v":[60,66,70,74,77],"r":2},"d_7#5(#9)-36":{"v":[50,60,66,70,77],"r":2},"d_7#5(#9)-69":{"v":[50,54,60,65,70],"r":2},"d_7#5(#9)-90":{"v":[54,60,65,70,74],"r":2},"d_7#5(\u266d9)-34":{"v":[50,60,66,70,75],"r":2},"d_7#5(\u266d9)-64":{"v":[50,54,60,63,70],"r":2},"d_7#5(\u266d9)-88":{"v":[54,60,63,70,74],"r":2},"d_7#5-105":{"v":[60,66,70,74,78],"r":2},"d_7#5-27":{"v":[50,60,66,70],"r":2},"d_7#9-109":{"v":[60,66,69,74,77],"r":2},"d_7#9-35":{"v":[50,60,66,69,77],"r":2},"d_7#9-67":{"v":[50,54,60,65],"r":2},"d_7#9-68":{"v":[50,54,60,65,69],"r":2},"d_7#9-89":{"v":[54,60,65,69,74],"r":2},"d_7-17":{"v":[50,60,66,69],"r":2},"d_7-51":{"v":[50,54,60,69],"r":2},"d_7\u266d5-29":{"v":[50,60,66,68],"r":2},"d_7\u266d9(\u266d5)-65":{"v":[50,54,60,63,68],"r":2},"d_7\u266d9-107":{"v":[60,66,69,75,81],"r":2},"d_7\u266d9-32":{"v":[50,60,66,69,75],"r":2},"d_7\u266d9-62":{"v":[50,54,60,63,69],"r":2},"d_7\u266d9-86":{"v":[54,60,63,69,74],"r":2},"d_9#5(\u266d5)-112":{"v":[60,66,70,76,80],"r":2},"d_9#5-28":{"v":[50,60,66,70,76],"r":2},"d_9#5-59":{"v":[50,54,60,64,70],"r":2},"d_9#5-83":{"v":[54,60,64,70,74],"r":2},"d_9-19":{"v":[50,60,66,69,76],"r":2},"d_9-52":{"v":[50,54,60,64,69],"r":2},"d_9-78":{"v":[54,60,64,69,74],"r":2},"d_9/11-99":{"v":[60,65,69,76,79],"r":2},"d_9\u266d5-30":{"v":[50,60,66,68,76],"r":2},"d_9\u266d5-60":{"v":[50,54,60,64,68],"r":2},"d_9\u266d5-84":{"v":[54,60,64,68,74],"r":2},"d_M7#11-22":{"v":[50,61,66,68],"r":2},"d_M7#11-55":{"v":[50,54,61,64,68],"r":2},"d_M7(add#11)-24":{"v":[50,61,66,68,76],"r":2},"d_M7(add#11/6)-23":{"v":[50,61,66,68,71],"r":2},"d_M7(add#11/6)-56":{"v":[50,54,61,64,68,71],"r":2},"d_M7(add6)-1":{"v":[50,61,66,71],"r":2},"d_M7(add6/9)-3":{"v":[50,61,66,71,76],"r":2},"d_M7-0":{"v":[50,61,66,69],"r":2},"d_M7-39":{"v":[50,54,61,69],"r":2},"d_M9(add6)-41":{"v":[50,54,61,64,71],"r":2},"d_M9(add6)-72":{"v":[54,59,64,69,73],"r":2},"d_M9(add6)-93":{"v":[61,66,71,76,81],"r":2},"d_M9-2":{"v":[50,61,66,69,76],"r":2},"d_M9-40":{"v":[50,54,61,64,69],"r":2},"d_dim-102":{"v":[59,65,68,74,80],"r":2},"d_dim-113":{"v":[47,53,56,62,70],"r":2},"d_dim-21":{"v":[50,59,65,68],"r":2},"d_dim-37":{"v":[50,59,65,70],"r":2},"d_dim-38":{"v":[50,59,65,68,73],"r":2},"d_dim-54":{"v":[50,53,59,68],"r":2},"d_dim-70":{"v":[50,53,59,64,68],"r":2},"d_dim-80":{"v":[53,59,62,68,74],"r":2},"d_dim-92":{"v":[53,59,62,68,73],"r":2},"d_m(Maj7)-10":{"v":[50,61,65,69],"r":2},"d_m(Maj7)-11":{"v":[50,57,65,73],"r":2},"d_m(Maj7)-44":{"v":[50,53,61,69],"r":2},"d_m(add9)(Maj7)-12":{"v":[50,61,65,69,76],"r":2},"d_m(add9)(Maj7)-45":{"v":[50,53,61,64,69],"r":2},"d_m11-16":{"v":[50,60,65,67],"r":2},"d_m11-49":{"v":[50,53,60,64,67],"r":2},"d_m11-50":{"v":[50,55,60,65,69],"r":2},"d_m11-77":{"v":[53,57,60,62,64,67],"r":2},"d_m11-98":{"v":[60,65,69,74,79],"r":2},"d_m11\u266d5-104":{"v":[56,62,67,72,77],"r":2},"d_m6(Maj7)-74":{"v":[53,59,64,69,73],"r":2},"d_m6-6":{"v":[50,59,65,69],"r":2},"d_m6-7":{"v":[50,57,65,71],"r":2},"d_m6/9(Maj7)-95":{"v":[59,65,69,73,76],"r":2},"d_m6/9-43":{"v":[50,53,59,64,69],"r":2},"d_m6/9-73":{"v":[53,59,64,69,74],"r":2},"d_m6/9-8":{"v":[50,57,65,71,76],"r":2},"d_m6/9-9":{"v":[50,59,65,69,76],"r":2},"d_m7-13":{"v":[50,60,65,69],"r":2},"d_m7-14":{"v":[50,60,65,69,74],"r":2},"d_m7-46":{"v":[50,53,60,69],"r":2},"d_m7-47":{"v":[50,53,60,62,69],"r":2},"d_m7-75":{"v":[53,60,62,69,74],"r":2},"d_m7-96":{"v":[60,65,69,74,81],"r":2},"d_m7\u266d5-103":{"v":[56,62,65,72,77],"r":2},"d_m7\u266d5-25":{"v":[50,60,65,68],"r":2},"d_m7\u266d5-26":{"v":[50,60,65,68,74],"r":2},"d_m7\u266d5-57":{"v":[50,53,60,68],"r":2},"d_m7\u266d5-58":{"v":[50,53,60,62,68],"r":2},"d_m7\u266d5-81":{"v":[50,56,60,65,72],"r":2},"d_m9(add6)-94":{"v":[59,65,69,76,81],"r":2},"d_m9-15":{"v":[50,60,65,69,76],"r":2},"d_m9-48":{"v":[50,53,60,64,69],"r":2},"d_m9-76":{"v":[53,60,64,69,74],"r":2},"d_m9-97":{"v":[60,65,69,76,81],"r":2},"d_m\u266d5-82":{"v":[50,56,60,67,72],"r":2},"ds_13#9-110":{"v":[61,67,72,75,78],"r":3},"ds_13-100":{"v":[49,55,60,65,70],"r":3},"ds_13-101":{"v":[49,55,60,65,70,75],"r":3},"ds_13-18":{"v":[51,61,67,72],"r":3},"ds_13-20":{"v":[51,61,67,72,77],"r":3},"ds_13-53":{"v":[51,55,61,65,72],"r":3},"ds_13-79":{"v":[55,61,65,72,75],"r":3},"ds_13\u266d5(\u266d9)-66":{"v":[51,55,61,64,69,72],"r":3},"ds_13\u266d5-106":{"v":[61,67,72,77,81],"r":3},"ds_13\u266d5-31":{"v":[51,61,67,69,72],"r":3},"ds_13\u266d5-33":{"v":[51,61,67,72,76],"r":3},"ds_13\u266d5-61":{"v":[51,55,61,65,69,72],"r":3},"ds_13\u266d5-85":{"v":[55,61,65,69,72],"r":3},"ds_13\u266d9-108":{"v":[49,55,60,64,70],"r":3},"ds_13\u266d9-63":{"v":[51,55,61,64,72],"r":3},"ds_13\u266d9-87":{"v":[55,61,64,72,75],"r":3},"ds_6-4":{"v":[51,58,67,72],"r":3},"ds_6/9-42":{"v":[51,55,60,65,70],"r":3},"ds_6/9-5":{"v":[51,58,67,72,77],"r":3},"ds_6/9-71":{"v":[55,60,65,70,75],"r":3},"ds_7 alt.-91":{"v":[55,61,66,71,76],"r":3},"ds_7#5(#9)-111":{"v":[61,67,71,75,78],"r":3},"ds_7#5(#9)-36":{"v":[51,61,67,71,78],"r":3},"ds_7#5(#9)-69":{"v":[51,55,61,66,71],"r":3},"ds_7#5(#9)-90":{"v":[55,61,66,71,75],"r":3},"ds_7#5(\u266d9)-34":{"v":[51,61,67,71,76],"r":3},"ds_7#5(\u266d9)-64":{"v":[51,55,61,64,71],"r":3},"ds_7#5(\u266d9)-88":{"v":[55,61,64,71,75],"r":3},"ds_7#5-105":{"v":[61,67,71,75,79],"r":3},"ds_7#5-27":{"v":[51,61,67,71],"r":3},"ds_7#9-109":{"v":[61,67,70,75,78],"r":3},"ds_7#9-35":{"v":[51,61,67,70,78],"r":3},"ds_7#9-67":{"v":[51,55,61,66],"r":3},"ds_7#9-68":{"v":[51,55,61,66,70],"r":3},"ds_7#9-89":{"v":[55,61,66,70,75],"r":3},"ds_7-17":{"v":[51,61,67,70],"r":3},"ds_7-51":{"v":[51,55,61,70],"r":3},"ds_7\u266d5-29":{"v":[51,61,67,69],"r":3},"ds_7\u266d9(\u266d5)-65":{"v":[51,55,61,64,69],"r":3},"ds_7\u266d9-107":{"v":[49,55,58,64,70],"r":3},"ds_7\u266d9-32":{"v":[51,61,67,70,76],"r":3},"ds_7\u266d9-62":{"v":[51,55,61,64,70],"r":3},"ds_7\u266d9-86":{"v":[55,61,64,70,75],"r":3},"ds_9#5(\u266d5)-112":{"v":[61,67,71,77,81],"r":3},"ds_9#5-28":{"v":[51,61,67,71,77],"r":3},"ds_9#5-59":{"v":[51,55,61,65,71],"r":3},"ds_9#5-83":{"v":[55,61,65,71,75],"r":3},"ds_9-19":{"v":[51,61,67,70,77],"r":3},"ds_9-52":{"v":[51,55,61,65,70],"r":3},"ds_9-78":{"v":[55,61,65,70,75],"r":3},"ds_9/11-99":{"v":[61,66,70,77,80],"r":3},"ds_9\u266d5-30":{"v":[51,61,67,69,77],"r":3},"ds_9\u266d5-60":{"v":[51,55,61,65,69],"r":3},"ds_9\u266d5-84":{"v":[55,61,65,69,75],"r":3},"ds_M7#11-22":{"v":[51,62,67,69],"r":3},"ds_M7#11-55":{"v":[51,55,62,65,69],"r":3},"ds_M7(add#11)-24":{"v":[51,62,67,69,77],"r":3},"ds_M7(add#11/6)-23":{"v":[51,62,67,69,72],"r":3},"ds_M7(add#11/6)-56":{"v":[51,55,62,65,69,72],"r":3},"ds_M7(add6)-1":{"v":[51,62,67,72],"r":3},"ds_M7(add6/9)-3":{"v":[51,62,67,72,77],"r":3},"ds_M7-0":{"v":[51,62,67,70],"r":3},"ds_M7-39":{"v":[51,55,62,70],"r":3},"ds_M9(add6)-41":{"v":[51,55,62,65,72],"r":3},"ds_M9(add6)-72":{"v":[55,60,65,70,74],"r":3},"ds_M9(add6)-93":{"v":[50,55,60,65,70],"r":3},"ds_M9-2":{"v":[51,62,67,70,77],"r":3},"ds_M9-40":{"v":[51,55,62,65,70],"r":3},"ds_dim-102":{"v":[60,66,69,75,81],"r":3},"ds_dim-113":{"v":[48,54,57,63,71],"r":3},"ds_dim-21":{"v":[51,60,66,69],"r":3},"ds_dim-37":{"v":[51,60,66,71],"r":3},"ds_dim-38":{"v":[51,60,66,69,74],"r":3},"ds_dim-54":{"v":[51,54,60,69],"r":3},"ds_dim-70":{"v":[51,54,60,65,69],"r":3},"ds_dim-80":{"v":[54,60,63,69,75],"r":3},"ds_dim-92":{"v":[54,60,63,69,74],"r":3},"ds_m(Maj7)-10":{"v":[51,62,66,70],"r":3},"ds_m(Maj7)-11":{"v":[51,58,66,74],"r":3},"ds_m(Maj7)-44":{"v":[51,54,62,70],"r":3},"ds_m(add9)(Maj7)-12":{"v":[51,62,66,70,77],"r":3},"ds_m(add9)(Maj7)-45":{"v":[51,54,62,65,70],"r":3},"ds_m11-16":{"v":[51,61,66,68],"r":3},"ds_m11-49":{"v":[51,54,61,65,68],"r":3},"ds_m11-50":{"v":[51,56,61,66,70],"r":3},"ds_m11-77":{"v":[54,58,61,63,65,68],"r":3},"ds_m11-98":{"v":[61,66,70,75,80],"r":3},"ds_m11\u266d5-104":{"v":[57,63,68,73,78],"r":3},"ds_m6(Maj7)-74":{"v":[54,60,65,70,74],"r":3},"ds_m6-6":{"v":[51,60,66,70],"r":3},"ds_m6-7":{"v":[51,58,66,72],"r":3},"ds_m6/9(Maj7)-95":{"v":[60,66,70,74,77],"r":3},"ds_m6/9-43":{"v":[51,54,60,65,70],"r":3},"ds_m6/9-73":{"v":[54,60,65,70,75],"r":3},"ds_m6/9-8":{"v":[51,58,66,72,77],"r":3},"ds_m6/9-9":{"v":[51,60,66,70,77],"r":3},"ds_m7-13":{"v":[51,61,66,70],"r":3},"ds_m7-14":{"v":[51,61,66,70,75],"r":3},"ds_m7-46":{"v":[51,54,61,70],"r":3},"ds_m7-47":{"v":[51,54,61,63,70],"r":3},"ds_m7-75":{"v":[54,61,63,70,75],"r":3},"ds_m7-96":{"v":[49,54,58,63,70],"r":3},"ds_m7\u266d5-103":{"v":[57,63,66,73,78],"r":3},"ds_m7\u266d5-25":{"v":[51,61,66,69],"r":3},"ds_m7\u266d5-26":{"v":[51,61,66,69,75],"r":3},"ds_m7\u266d5-57":{"v":[51,54,61,69],"r":3},"ds_m7\u266d5-58":{"v":[51,54,61,63,69],"r":3},"ds_m7\u266d5-81":{"v":[51,57,61,66,73],"r":3},"ds_m9(add6)-94":{"v":[48,54,58,65,70],"r":3},"ds_m9-15":{"v":[51,61,66,70,77],"r":3},"ds_m9-48":{"v":[51,54,61,65,70],"r":3},"ds_m9-76":{"v":[54,61,65,70,75],"r":3},"ds_m9-97":{"v":[49,54,58,65,70],"r":3},"ds_m\u266d5-82":{"v":[51,57,61,68,73],"r":3},"e_13#9-110":{"v":[62,68,73,76,79],"r":4},"e_13-100":{"v":[50,56,61,66,71],"r":4},"e_13-101":{"v":[50,56,61,66,71,76],"r":4},"e_13-18":{"v":[52,62,68,73],"r":4},"e_13-20":{"v":[52,62,68,73,78],"r":4},"e_13-53":{"v":[52,56,62,66,73],"r":4},"e_13-79":{"v":[56,62,66,73,76],"r":4},"e_13\u266d5(\u266d9)-66":{"v":[52,56,62,65,70,73],"r":4},"e_13\u266d5-106":{"v":[50,56,61,66,70],"r":4},"e_13\u266d5-31":{"v":[52,62,68,70,73],"r":4},"e_13\u266d5-33":{"v":[52,62,68,73,77],"r":4},"e_13\u266d5-61":{"v":[52,56,62,66,70,73],"r":4},"e_13\u266d5-85":{"v":[56,62,66,70,73],"r":4},"e_13\u266d9-108":{"v":[50,56,61,65,71],"r":4},"e_13\u266d9-63":{"v":[52,56,62,65,73],"r":4},"e_13\u266d9-87":{"v":[56,62,65,73,76],"r":4},"e_6-4":{"v":[52,59,68,73],"r":4},"e_6/9-42":{"v":[52,56,61,66,71],"r":4},"e_6/9-5":{"v":[52,59,68,73,78],"r":4},"e_6/9-71":{"v":[56,61,66,71,76],"r":4},"e_7 alt.-91":{"v":[56,62,67,72,77],"r":4},"e_7#5(#9)-111":{"v":[62,68,72,76,79],"r":4},"e_7#5(#9)-36":{"v":[52,62,68,72,79],"r":4},"e_7#5(#9)-69":{"v":[52,56,62,67,72],"r":4},"e_7#5(#9)-90":{"v":[56,62,67,72,76],"r":4},"e_7#5(\u266d9)-34":{"v":[52,62,68,72,77],"r":4},"e_7#5(\u266d9)-64":{"v":[52,56,62,65,72],"r":4},"e_7#5(\u266d9)-88":{"v":[56,62,65,72,76],"r":4},"e_7#5-105":{"v":[62,68,72,76,80],"r":4},"e_7#5-27":{"v":[52,62,68,72],"r":4},"e_7#9-109":{"v":[62,68,71,76,79],"r":4},"e_7#9-35":{"v":[52,62,68,71,79],"r":4},"e_7#9-67":{"v":[52,56,62,67],"r":4},"e_7#9-68":{"v":[52,56,62,67,71],"r":4},"e_7#9-89":{"v":[56,62,67,71,76],"r":4},"e_7-17":{"v":[52,62,68,71],"r":4},"e_7-51":{"v":[52,56,62,71],"r":4},"e_7\u266d5-29":{"v":[52,62,68,70],"r":4},"e_7\u266d9(\u266d5)-65":{"v":[52,56,62,65,70],"r":4},"e_7\u266d9-107":{"v":[50,56,59,65,71],"r":4},"e_7\u266d9-32":{"v":[52,62,68,71,77],"r":4},"e_7\u266d9-62":{"v":[52,56,62,65,71],"r":4},"e_7\u266d9-86":{"v":[56,62,65,71,76],"r":4},"e_9#5(\u266d5)-112":{"v":[50,56,60,66,70],"r":4},"e_9#5-28":{"v":[52,62,68,72,78],"r":4},"e_9#5-59":{"v":[52,56,62,66,72],"r":4},"e_9#5-83":{"v":[56,62,66,72,76],"r":4},"e_9-19":{"v":[52,62,68,71,78],"r":4},"e_9-52":{"v":[52,56,62,66,71],"r":4},"e_9-78":{"v":[56,62,66,71,76],"r":4},"e_9/11-99":{"v":[62,67,71,78,81],"r":4},"e_9\u266d5-30":{"v":[52,62,68,70,78],"r":4},"e_9\u266d5-60":{"v":[52,56,62,66,70],"r":4},"e_9\u266d5-84":{"v":[56,62,66,70,76],"r":4},"e_M7#11-22":{"v":[52,63,68,70],"r":4},"e_M7#11-55":{"v":[52,56,63,66,70],"r":4},"e_M7(add#11)-24":{"v":[52,63,68,70,78],"r":4},"e_M7(add#11/6)-23":{"v":[52,63,68,70,73],"r":4},"e_M7(add#11/6)-56":{"v":[52,56,63,66,70,73],"r":4},"e_M7(add6)-1":{"v":[52,63,68,73],"r":4},"e_M7(add6/9)-3":{"v":[52,63,68,73,78],"r":4},"e_M7-0":{"v":[52,63,68,71],"r":4},"e_M7-39":{"v":[52,56,63,71],"r":4},"e_M9(add6)-41":{"v":[52,56,63,66,73],"r":4},"e_M9(add6)-72":{"v":[56,61,66,71,75],"r":4},"e_M9(add6)-93":{"v":[51,56,61,66,71],"r":4},"e_M9-2":{"v":[52,63,68,71,78],"r":4},"e_M9-40":{"v":[52,56,63,66,71],"r":4},"e_dim-102":{"v":[49,55,58,64,70],"r":4},"e_dim-113":{"v":[49,55,58,64,72],"r":4},"e_dim-21":{"v":[52,61,67,70],"r":4},"e_dim-37":{"v":[52,61,67,72],"r":4},"e_dim-38":{"v":[52,61,67,70,75],"r":4},"e_dim-54":{"v":[52,55,61,70],"r":4},"e_dim-70":{"v":[52,55,61,66,70],"r":4},"e_dim-80":{"v":[55,61,64,70,76],"r":4},"e_dim-92":{"v":[55,61,64,70,75],"r":4},"e_m(Maj7)-10":{"v":[52,63,67,71],"r":4},"e_m(Maj7)-11":{"v":[52,59,67,75],"r":4},"e_m(Maj7)-44":{"v":[52,55,63,71],"r":4},"e_m(add9)(Maj7)-12":{"v":[52,63,67,71,78],"r":4},"e_m(add9)(Maj7)-45":{"v":[52,55,63,66,71],"r":4},"e_m11-16":{"v":[52,62,67,69],"r":4},"e_m11-49":{"v":[52,55,62,66,69],"r":4},"e_m11-50":{"v":[52,57,62,67,71],"r":4},"e_m11-77":{"v":[55,59,62,64,66,69],"r":4},"e_m11-98":{"v":[62,67,71,76,81],"r":4},"e_m11\u266d5-104":{"v":[58,64,69,74,79],"r":4},"e_m6(Maj7)-74":{"v":[55,61,66,71,75],"r":4},"e_m6-6":{"v":[52,61,67,71],"r":4},"e_m6-7":{"v":[52,59,67,73],"r":4},"e_m6/9(Maj7)-95":{"v":[61,67,71,75,78],"r":4},"e_m6/9-43":{"v":[52,55,61,66,71],"r":4},"e_m6/9-73":{"v":[55,61,66,71,76],"r":4},"e_m6/9-8":{"v":[52,59,67,73,78],"r":4},"e_m6/9-9":{"v":[52,61,67,71,78],"r":4},"e_m7-13":{"v":[52,62,67,71],"r":4},"e_m7-14":{"v":[52,62,67,71,76],"r":4},"e_m7-46":{"v":[52,55,62,71],"r":4},"e_m7-47":{"v":[52,55,62,64,71],"r":4},"e_m7-75":{"v":[55,62,64,71,76],"r":4},"e_m7-96":{"v":[50,55,59,64,71],"r":4},"e_m7\u266d5-103":{"v":[58,64,67,74,79],"r":4},"e_m7\u266d5-25":{"v":[52,62,67,70],"r":4},"e_m7\u266d5-26":{"v":[52,62,67,70,76],"r":4},"e_m7\u266d5-57":{"v":[52,55,62,70],"r":4},"e_m7\u266d5-58":{"v":[52,55,62,64,70],"r":4},"e_m7\u266d5-81":{"v":[52,58,62,67,74],"r":4},"e_m9(add6)-94":{"v":[49,55,59,66,71],"r":4},"e_m9-15":{"v":[52,62,67,71,78],"r":4},"e_m9-48":{"v":[52,55,62,66,71],"r":4},"e_m9-76":{"v":[55,62,66,71,76],"r":4},"e_m9-97":{"v":[50,55,59,66,71],"r":4},"e_m\u266d5-82":{"v":[52,58,62,69,74],"r":4},"f_13#9-110":{"v":[63,69,74,77,80],"r":5},"f_13-100":{"v":[51,57,62,67,72],"r":5},"f_13-101":{"v":[51,57,62,67,72,77],"r":5},"f_13-18":{"v":[53,63,69,74],"r":5},"f_13-20":{"v":[53,63,69,74,79],"r":5},"f_13-53":{"v":[53,57,63,67,74],"r":5},"f_13-79":{"v":[57,63,67,74,77],"r":5},"f_13\u266d5(\u266d9)-66":{"v":[53,57,63,66,71,74],"r":5},"f_13\u266d5-106":{"v":[51,57,62,67,71],"r":5},"f_13\u266d5-31":{"v":[53,63,69,71,74],"r":5},"f_13\u266d5-33":{"v":[53,63,69,74,78],"r":5},"f_13\u266d5-61":{"v":[53,57,63,67,71,74],"r":5},"f_13\u266d5-85":{"v":[57,63,67,71,74],"r":5},"f_13\u266d9-108":{"v":[51,57,62,66,72],"r":5},"f_13\u266d9-63":{"v":[53,57,63,66,74],"r":5},"f_13\u266d9-87":{"v":[57,63,66,74,77],"r":5},"f_6-4":{"v":[53,60,69,74],"r":5},"f_6/9-42":{"v":[53,57,62,67,72],"r":5},"f_6/9-5":{"v":[53,60,69,74,79],"r":5},"f_6/9-71":{"v":[57,62,67,72,77],"r":5},"f_7 alt.-91":{"v":[57,63,68,73,78],"r":5},"f_7#5(#9)-111":{"v":[63,69,73,77,80],"r":5},"f_7#5(#9)-36":{"v":[53,63,69,73,80],"r":5},"f_7#5(#9)-69":{"v":[53,57,63,68,73],"r":5},"f_7#5(#9)-90":{"v":[57,63,68,73,77],"r":5},"f_7#5(\u266d9)-34":{"v":[53,63,69,73,78],"r":5},"f_7#5(\u266d9)-64":{"v":[53,57,63,66,73],"r":5},"f_7#5(\u266d9)-88":{"v":[57,63,66,73,77],"r":5},"f_7#5-105":{"v":[63,69,73,77,81],"r":5},"f_7#5-27":{"v":[53,63,69,73],"r":5},"f_7#9-109":{"v":[63,69,72,77,80],"r":5},"f_7#9-35":{"v":[53,63,69,72,80],"r":5},"f_7#9-67":{"v":[53,57,63,68],"r":5},"f_7#9-68":{"v":[53,57,63,68,72],"r":5},"f_7#9-89":{"v":[57,63,68,72,77],"r":5},"f_7-17":{"v":[53,63,69,72],"r":5},"f_7-51":{"v":[53,57,63,72],"r":5},"f_7\u266d5-29":{"v":[53,63,69,71],"r":5},"f_7\u266d9(\u266d5)-65":{"v":[53,57,63,66,71],"r":5},"f_7\u266d9-107":{"v":[51,57,60,66,72],"r":5},"f_7\u266d9-32":{"v":[53,63,69,72,78],"r":5},"f_7\u266d9-62":{"v":[53,57,63,66,72],"r":5},"f_7\u266d9-86":{"v":[57,63,66,72,77],"r":5},"f_9#5(\u266d5)-112":{"v":[51,57,61,67,71],"r":5},"f_9#5-28":{"v":[53,63,69,73,79],"r":5},"f_9#5-59":{"v":[53,57,63,67,73],"r":5},"f_9#5-83":{"v":[57,63,67,73,77],"r":5},"f_9-19":{"v":[53,63,69,72,79],"r":5},"f_9-52":{"v":[53,57,63,67,72],"r":5},"f_9-78":{"v":[57,63,67,72,77],"r":5},"f_9/11-99":{"v":[51,56,60,67,70],"r":5},"f_9\u266d5-30":{"v":[53,63,69,71,79],"r":5},"f_9\u266d5-60":{"v":[53,57,63,67,71],"r":5},"f_9\u266d5-84":{"v":[57,63,67,71,77],"r":5},"f_M7#11-22":{"v":[53,64,69,71],"r":5},"f_M7#11-55":{"v":[53,57,64,67,71],"r":5},"f_M7(add#11)-24":{"v":[53,64,69,71,79],"r":5},"f_M7(add#11/6)-23":{"v":[53,64,69,71,74],"r":5},"f_M7(add#11/6)-56":{"v":[53,57,64,67,71,74],"r":5},"f_M7(add6)-1":{"v":[53,64,69,74],"r":5},"f_M7(add6/9)-3":{"v":[53,64,69,74,79],"r":5},"f_M7-0":{"v":[53,64,69,72],"r":5},"f_M7-39":{"v":[53,57,64,72],"r":5},"f_M9(add6)-41":{"v":[53,57,64,67,74],"r":5},"f_M9(add6)-72":{"v":[57,62,67,72,76],"r":5},"f_M9(add6)-93":{"v":[52,57,62,67,72],"r":5},"f_M9-2":{"v":[53,64,69,72,79],"r":5},"f_M9-40":{"v":[53,57,64,67,72],"r":5},"f_dim-102":{"v":[50,56,59,65,71],"r":5},"f_dim-113":{"v":[50,56,59,65,73],"r":5},"f_dim-21":{"v":[53,62,68,71],"r":5},"f_dim-37":{"v":[53,62,68,73],"r":5},"f_dim-38":{"v":[53,62,68,71,76],"r":5},"f_dim-54":{"v":[53,56,62,71],"r":5},"f_dim-70":{"v":[53,56,62,67,71],"r":5},"f_dim-80":{"v":[56,62,65,71,77],"r":5},"f_dim-92":{"v":[56,62,65,71,76],"r":5},"f_m(Maj7)-10":{"v":[53,64,68,72],"r":5},"f_m(Maj7)-11":{"v":[53,60,68,76],"r":5},"f_m(Maj7)-44":{"v":[53,56,64,72],"r":5},"f_m(add9)(Maj7)-12":{"v":[53,64,68,72,79],"r":5},"f_m(add9)(Maj7)-45":{"v":[53,56,64,67,72],"r":5},"f_m11-16":{"v":[53,63,68,70],"r":5},"f_m11-49":{"v":[53,56,63,67,70],"r":5},"f_m11-50":{"v":[53,58,63,68,72],"r":5},"f_m11-77":{"v":[56,60,63,65,67,70],"r":5},"f_m11-98":{"v":[51,56,60,65,70],"r":5},"f_m11\u266d5-104":{"v":[59,65,70,75,80],"r":5},"f_m6(Maj7)-74":{"v":[56,62,67,72,76],"r":5},"f_m6-6":{"v":[53,62,68,72],"r":5},"f_m6-7":{"v":[53,60,68,74],"r":5},"f_m6/9(Maj7)-95":{"v":[62,68,72,76,79],"r":5},"f_m6/9-43":{"v":[53,56,62,67,72],"r":5},"f_m6/9-73":{"v":[56,62,67,72,77],"r":5},"f_m6/9-8":{"v":[53,60,68,74,79],"r":5},"f_m6/9-9":{"v":[53,62,68,72,79],"r":5},"f_m7-13":{"v":[53,63,68,72],"r":5},"f_m7-14":{"v":[53,63,68,72,77],"r":5},"f_m7-46":{"v":[53,56,63,72],"r":5},"f_m7-47":{"v":[53,56,63,65,72],"r":5},"f_m7-75":{"v":[56,63,65,72,77],"r":5},"f_m7-96":{"v":[51,56,60,65,72],"r":5},"f_m7\u266d5-103":{"v":[59,65,68,75,80],"r":5},"f_m7\u266d5-25":{"v":[53,63,68,71],"r":5},"f_m7\u266d5-26":{"v":[53,63,68,71,77],"r":5},"f_m7\u266d5-57":{"v":[53,56,63,71],"r":5},"f_m7\u266d5-58":{"v":[53,56,63,65,71],"r":5},"f_m7\u266d5-81":{"v":[53,59,63,68,75],"r":5},"f_m9(add6)-94":{"v":[50,56,60,67,72],"r":5},"f_m9-15":{"v":[53,63,68,72,79],"r":5},"f_m9-48":{"v":[53,56,63,67,72],"r":5},"f_m9-76":{"v":[56,63,67,72,77],"r":5},"f_m9-97":{"v":[51,56,60,67,72],"r":5},"f_m\u266d5-82":{"v":[53,59,63,70,75],"r":5},"fs_13#9-110":{"v":[64,70,75,78,81],"r":6},"fs_13-100":{"v":[52,58,63,68,73],"r":6},"fs_13-101":{"v":[52,58,63,68,73,78],"r":6},"fs_13-18":{"v":[54,64,70,75],"r":6},"fs_13-20":{"v":[54,64,70,75,80],"r":6},"fs_13-53":{"v":[54,58,64,68,75],"r":6},"fs_13-79":{"v":[58,64,68,75,78],"r":6},"fs_13\u266d5(\u266d9)-66":{"v":[54,58,64,67,72,75],"r":6},"fs_13\u266d5-106":{"v":[52,58,63,68,72],"r":6},"fs_13\u266d5-31":{"v":[54,64,70,72,75],"r":6},"fs_13\u266d5-33":{"v":[54,64,70,75,79],"r":6},"fs_13\u266d5-61":{"v":[54,58,64,68,72,75],"r":6},"fs_13\u266d5-85":{"v":[58,64,68,72,75],"r":6},"fs_13\u266d9-108":{"v":[52,58,63,67,73],"r":6},"fs_13\u266d9-63":{"v":[54,58,64,67,75],"r":6},"fs_13\u266d9-87":{"v":[58,64,67,75,78],"r":6},"fs_6-4":{"v":[54,61,70,75],"r":6},"fs_6/9-42":{"v":[54,58,63,68,73],"r":6},"fs_6/9-5":{"v":[54,61,70,75,80],"r":6},"fs_6/9-71":{"v":[58,63,68,73,78],"r":6},"fs_7 alt.-91":{"v":[58,64,69,74,79],"r":6},"fs_7#5(#9)-111":{"v":[64,70,74,78,81],"r":6},"fs_7#5(#9)-36":{"v":[54,64,70,74,81],"r":6},"fs_7#5(#9)-69":{"v":[54,58,64,69,74],"r":6},"fs_7#5(#9)-90":{"v":[58,64,69,74,78],"r":6},"fs_7#5(\u266d9)-34":{"v":[54,64,70,74,79],"r":6},"fs_7#5(\u266d9)-64":{"v":[54,58,64,67,74],"r":6},"fs_7#5(\u266d9)-88":{"v":[58,64,67,74,78],"r":6},"fs_7#5-105":{"v":[52,58,62,66,70],"r":6},"fs_7#5-27":{"v":[54,64,70,74],"r":6},"fs_7#9-109":{"v":[64,70,73,78,81],"r":6},"fs_7#9-35":{"v":[54,64,70,73,81],"r":6},"fs_7#9-67":{"v":[54,58,64,69],"r":6},"fs_7#9-68":{"v":[54,58,64,69,73],"r":6},"fs_7#9-89":{"v":[58,64,69,73,78],"r":6},"fs_7-17":{"v":[54,64,70,73],"r":6},"fs_7-51":{"v":[54,58,64,73],"r":6},"fs_7\u266d5-29":{"v":[54,64,70,72],"r":6},"fs_7\u266d9(\u266d5)-65":{"v":[54,58,64,67,72],"r":6},"fs_7\u266d9-107":{"v":[52,58,61,67,73],"r":6},"fs_7\u266d9-32":{"v":[54,64,70,73,79],"r":6},"fs_7\u266d9-62":{"v":[54,58,64,67,73],"r":6},"fs_7\u266d9-86":{"v":[58,64,67,73,78],"r":6},"fs_9#5(\u266d5)-112":{"v":[52,58,62,68,72],"r":6},"fs_9#5-28":{"v":[54,64,70,74,80],"r":6},"fs_9#5-59":{"v":[54,58,64,68,74],"r":6},"fs_9#5-83":{"v":[58,64,68,74,78],"r":6},"fs_9-19":{"v":[54,64,70,73,80],"r":6},"fs_9-52":{"v":[54,58,64,68,73],"r":6},"fs_9-78":{"v":[58,64,68,73,78],"r":6},"fs_9/11-99":{"v":[52,57,61,68,71],"r":6},"fs_9\u266d5-30":{"v":[54,64,70,72,80],"r":6},"fs_9\u266d5-60":{"v":[54,58,64,68,72],"r":6},"fs_9\u266d5-84":{"v":[58,64,68,72,78],"r":6},"fs_M7#11-22":{"v":[54,65,70,72],"r":6},"fs_M7#11-55":{"v":[54,58,65,68,72],"r":6},"fs_M7(add#11)-24":{"v":[54,65,70,72,80],"r":6},"fs_M7(add#11/6)-23":{"v":[54,65,70,72,75],"r":6},"fs_M7(add#11/6)-56":{"v":[54,58,65,68,72,75],"r":6},"fs_M7(add6)-1":{"v":[54,65,70,75],"r":6},"fs_M7(add6/9)-3":{"v":[54,65,70,75,80],"r":6},"fs_M7-0":{"v":[54,65,70,73],"r":6},"fs_M7-39":{"v":[54,58,65,73],"r":6},"fs_M9(add6)-41":{"v":[54,58,65,68,75],"r":6},"fs_M9(add6)-72":{"v":[58,63,68,73,77],"r":6},"fs_M9(add6)-93":{"v":[53,58,63,68,73],"r":6},"fs_M9-2":{"v":[54,65,70,73,80],"r":6},"fs_M9-40":{"v":[54,58,65,68,73],"r":6},"fs_dim-102":{"v":[51,57,60,66,72],"r":6},"fs_dim-113":{"v":[51,57,60,66,74],"r":6},"fs_dim-21":{"v":[54,63,69,72],"r":6},"fs_dim-37":{"v":[54,63,69,74],"r":6},"fs_dim-38":{"v":[54,63,69,72,77],"r":6},"fs_dim-54":{"v":[54,57,63,72],"r":6},"fs_dim-70":{"v":[54,57,63,68,72],"r":6},"fs_dim-80":{"v":[57,63,66,72,78],"r":6},"fs_dim-92":{"v":[57,63,66,72,77],"r":6},"fs_m(Maj7)-10":{"v":[54,65,69,73],"r":6},"fs_m(Maj7)-11":{"v":[54,61,69,77],"r":6},"fs_m(Maj7)-44":{"v":[54,57,65,73],"r":6},"fs_m(add9)(Maj7)-12":{"v":[54,65,69,73,80],"r":6},"fs_m(add9)(Maj7)-45":{"v":[54,57,65,68,73],"r":6},"fs_m11-16":{"v":[54,64,69,71],"r":6},"fs_m11-49":{"v":[54,57,64,68,71],"r":6},"fs_m11-50":{"v":[54,59,64,69,73],"r":6},"fs_m11-77":{"v":[57,61,64,66,68,71],"r":6},"fs_m11-98":{"v":[52,57,61,66,71],"r":6},"fs_m11\u266d5-104":{"v":[60,66,71,76,81],"r":6},"fs_m6(Maj7)-74":{"v":[57,63,68,73,77],"r":6},"fs_m6-6":{"v":[54,63,69,73],"r":6},"fs_m6-7":{"v":[54,61,69,75],"r":6},"fs_m6/9(Maj7)-95":{"v":[63,69,73,77,80],"r":6},"fs_m6/9-43":{"v":[54,57,63,68,73],"r":6},"fs_m6/9-73":{"v":[57,63,68,73,78],"r":6},"fs_m6/9-8":{"v":[54,61,69,75,80],"r":6},"fs_m6/9-9":{"v":[54,63,69,73,80],"r":6},"fs_m7-13":{"v":[54,64,69,73],"r":6},"fs_m7-14":{"v":[54,64,69,73,78],"r":6},"fs_m7-46":{"v":[54,57,64,73],"r":6},"fs_m7-47":{"v":[54,57,64,66,73],"r":6},"fs_m7-75":{"v":[57,64,66,73,78],"r":6},"fs_m7-96":{"v":[52,57,61,66,73],"r":6},"fs_m7\u266d5-103":{"v":[60,66,69,76,81],"r":6},"fs_m7\u266d5-25":{"v":[54,64,69,72],"r":6},"fs_m7\u266d5-26":{"v":[54,64,69,72,78],"r":6},"fs_m7\u266d5-57":{"v":[54,57,64,72],"r":6},"fs_m7\u266d5-58":{"v":[54,57,64,66,72],"r":6},"fs_m7\u266d5-81":{"v":[54,60,64,69,76],"r":6},"fs_m9(add6)-94":{"v":[51,57,61,68,73],"r":6},"fs_m9-15":{"v":[54,64,69,73,80],"r":6},"fs_m9-48":{"v":[54,57,64,68,73],"r":6},"fs_m9-76":{"v":[57,64,68,73,78],"r":6},"fs_m9-97":{"v":[52,57,61,68,73],"r":6},"fs_m\u266d5-82":{"v":[54,60,64,71,76],"r":6},"g_13#9-110":{"v":[53,59,64,67,70],"r":7},"g_13-100":{"v":[53,59,64,69,74],"r":7},"g_13-101":{"v":[53,59,64,69,74,79],"r":7},"g_13-18":{"v":[55,65,71,76],"r":7},"g_13-20":{"v":[55,65,71,76,81],"r":7},"g_13-53":{"v":[55,59,65,69,76],"r":7},"g_13-79":{"v":[59,65,69,76,79],"r":7},"g_13\u266d5(\u266d9)-66":{"v":[55,59,65,68,73,76],"r":7},"g_13\u266d5-106":{"v":[53,59,64,69,73],"r":7},"g_13\u266d5-31":{"v":[55,65,71,73,76],"r":7},"g_13\u266d5-33":{"v":[55,65,71,76,80],"r":7},"g_13\u266d5-61":{"v":[55,59,65,69,73,76],"r":7},"g_13\u266d5-85":{"v":[59,65,69,73,76],"r":7},"g_13\u266d9-108":{"v":[53,59,64,68,74],"r":7},"g_13\u266d9-63":{"v":[55,59,65,68,76],"r":7},"g_13\u266d9-87":{"v":[59,65,68,76,79],"r":7},"g_6-4":{"v":[55,62,71,76],"r":7},"g_6/9-42":{"v":[55,59,64,69,74],"r":7},"g_6/9-5":{"v":[55,62,71,76,81],"r":7},"g_6/9-71":{"v":[59,64,69,74,79],"r":7},"g_7 alt.-91":{"v":[59,65,70,75,80],"r":7},"g_7#5(#9)-111":{"v":[53,59,63,67,70],"r":7},"g_7#5(#9)-36":{"v":[55,65,71,75,82],"r":7},"g_7#5(#9)-69":{"v":[55,59,65,70,75],"r":7},"g_7#5(#9)-90":{"v":[59,65,70,75,79],"r":7},"g_7#5(\u266d9)-34":{"v":[55,65,71,75,80],"r":7},"g_7#5(\u266d9)-64":{"v":[55,59,65,68,75],"r":7},"g_7#5(\u266d9)-88":{"v":[59,65,68,75,79],"r":7},"g_7#5-105":{"v":[53,59,63,67,71],"r":7},"g_7#5-27":{"v":[55,65,71,75],"r":7},"g_7#9-109":{"v":[53,59,62,67,70],"r":7},"g_7#9-35":{"v":[55,65,71,74,82],"r":7},"g_7#9-67":{"v":[55,59,65,70],"r":7},"g_7#9-68":{"v":[55,59,65,70,74],"r":7},"g_7#9-89":{"v":[59,65,70,74,79],"r":7},"g_7-17":{"v":[55,65,71,74],"r":7},"g_7-51":{"v":[55,59,65,74],"r":7},"g_7\u266d5-29":{"v":[55,65,71,73],"r":7},"g_7\u266d9(\u266d5)-65":{"v":[55,59,65,68,73],"r":7},"g_7\u266d9-107":{"v":[53,59,62,68,74],"r":7},"g_7\u266d9-32":{"v":[55,65,71,74,80],"r":7},"g_7\u266d9-62":{"v":[55,59,65,68,74],"r":7},"g_7\u266d9-86":{"v":[59,65,68,74,79],"r":7},"g_9#5(\u266d5)-112":{"v":[53,59,63,69,73],"r":7},"g_9#5-28":{"v":[55,65,71,75,81],"r":7},"g_9#5-59":{"v":[55,59,65,69,75],"r":7},"g_9#5-83":{"v":[59,65,69,75,79],"r":7},"g_9-19":{"v":[55,65,71,74,81],"r":7},"g_9-52":{"v":[55,59,65,69,74],"r":7},"g_9-78":{"v":[59,65,69,74,79],"r":7},"g_9/11-99":{"v":[53,58,62,69,72],"r":7},"g_9\u266d5-30":{"v":[55,65,71,73,81],"r":7},"g_9\u266d5-60":{"v":[55,59,65,69,73],"r":7},"g_9\u266d5-84":{"v":[59,65,69,73,79],"r":7},"g_M7#11-22":{"v":[55,66,71,73],"r":7},"g_M7#11-55":{"v":[55,59,66,69,73],"r":7},"g_M7(add#11)-24":{"v":[55,66,71,73,81],"r":7},"g_M7(add#11/6)-23":{"v":[55,66,71,73,76],"r":7},"g_M7(add#11/6)-56":{"v":[55,59,66,69,73,76],"r":7},"g_M7(add6)-1":{"v":[55,66,71,76],"r":7},"g_M7(add6/9)-3":{"v":[55,66,71,76,81],"r":7},"g_M7-0":{"v":[55,66,71,74],"r":7},"g_M7-39":{"v":[55,59,66,74],"r":7},"g_M9(add6)-41":{"v":[55,59,66,69,76],"r":7},"g_M9(add6)-72":{"v":[59,64,69,74,78],"r":7},"g_M9(add6)-93":{"v":[54,59,64,69,74],"r":7},"g_M9-2":{"v":[55,66,71,74,81],"r":7},"g_M9-40":{"v":[55,59,66,69,74],"r":7},"g_dim-102":{"v":[52,58,61,67,73],"r":7},"g_dim-113":{"v":[52,58,61,67,75],"r":7},"g_dim-21":{"v":[55,64,70,73],"r":7},"g_dim-37":{"v":[55,64,70,75],"r":7},"g_dim-38":{"v":[55,64,70,73,78],"r":7},"g_dim-54":{"v":[55,58,64,73],"r":7},"g_dim-70":{"v":[55,58,64,69,73],"r":7},"g_dim-80":{"v":[58,64,67,73,79],"r":7},"g_dim-92":{"v":[58,64,67,73,78],"r":7},"g_m(Maj7)-10":{"v":[55,66,70,74],"r":7},"g_m(Maj7)-11":{"v":[55,62,70,78],"r":7},"g_m(Maj7)-44":{"v":[55,58,66,74],"r":7},"g_m(add9)(Maj7)-12":{"v":[55,66,70,74,81],"r":7},"g_m(add9)(Maj7)-45":{"v":[55,58,66,69,74],"r":7},"g_m11-16":{"v":[55,65,70,72],"r":7},"g_m11-49":{"v":[55,58,65,69,72],"r":7},"g_m11-50":{"v":[55,60,65,70,74],"r":7},"g_m11-77":{"v":[58,62,65,67,69,72],"r":7},"g_m11-98":{"v":[53,58,62,67,72],"r":7},"g_m11\u266d5-104":{"v":[49,55,60,65,70],"r":7},"g_m6(Maj7)-74":{"v":[58,64,69,74,78],"r":7},"g_m6-6":{"v":[55,64,70,74],"r":7},"g_m6-7":{"v":[55,62,70,76],"r":7},"g_m6/9(Maj7)-95":{"v":[64,70,74,78,81],"r":7},"g_m6/9-43":{"v":[55,58,64,69,74],"r":7},"g_m6/9-73":{"v":[58,64,69,74,79],"r":7},"g_m6/9-8":{"v":[55,62,70,76,81],"r":7},"g_m6/9-9":{"v":[55,64,70,74,81],"r":7},"g_m7-13":{"v":[55,65,70,74],"r":7},"g_m7-14":{"v":[55,65,70,74,79],"r":7},"g_m7-46":{"v":[55,58,65,74],"r":7},"g_m7-47":{"v":[55,58,65,67,74],"r":7},"g_m7-75":{"v":[58,65,67,74,79],"r":7},"g_m7-96":{"v":[53,58,62,67,74],"r":7},"g_m7\u266d5-103":{"v":[49,55,58,65,70],"r":7},"g_m7\u266d5-25":{"v":[55,65,70,73],"r":7},"g_m7\u266d5-26":{"v":[55,65,70,73,79],"r":7},"g_m7\u266d5-57":{"v":[55,58,65,73],"r":7},"g_m7\u266d5-58":{"v":[55,58,65,67,73],"r":7},"g_m7\u266d5-81":{"v":[55,61,65,70,77],"r":7},"g_m9(add6)-94":{"v":[52,58,62,69,74],"r":7},"g_m9-15":{"v":[55,65,70,74,81],"r":7},"g_m9-48":{"v":[55,58,65,69,74],"r":7},"g_m9-76":{"v":[58,65,69,74,79],"r":7},"g_m9-97":{"v":[53,58,62,69,74],"r":7},"g_m\u266d5-82":{"v":[55,61,65,72,77],"r":7},"gs_13#9-110":{"v":[54,60,65,68,71],"r":8},"gs_13-100":{"v":[54,60,65,70,75],"r":8},"gs_13-101":{"v":[54,60,65,70,75,80],"r":8},"gs_13-18":{"v":[56,66,72,77],"r":8},"gs_13-20":{"v":[56,66,72,77,82],"r":8},"gs_13-53":{"v":[56,60,66,70,77],"r":8},"gs_13-79":{"v":[60,66,70,77,80],"r":8},"gs_13\u266d5(\u266d9)-66":{"v":[56,60,66,69,74,77],"r":8},"gs_13\u266d5-106":{"v":[54,60,65,70,74],"r":8},"gs_13\u266d5-31":{"v":[56,66,72,74,77],"r":8},"gs_13\u266d5-33":{"v":[56,66,72,77,81],"r":8},"gs_13\u266d5-61":{"v":[56,60,66,70,74,77],"r":8},"gs_13\u266d5-85":{"v":[60,66,70,74,77],"r":8},"gs_13\u266d9-108":{"v":[54,60,65,69,75],"r":8},"gs_13\u266d9-63":{"v":[56,60,66,69,77],"r":8},"gs_13\u266d9-87":{"v":[60,66,69,77,80],"r":8},"gs_6-4":{"v":[56,63,72,77],"r":8},"gs_6/9-42":{"v":[56,60,65,70,75],"r":8},"gs_6/9-5":{"v":[56,63,72,77,82],"r":8},"gs_6/9-71":{"v":[60,65,70,75,80],"r":8},"gs_7 alt.-91":{"v":[60,66,71,76,81],"r":8},"gs_7#5(#9)-111":{"v":[54,60,64,68,71],"r":8},"gs_7#5(#9)-36":{"v":[44,54,60,64,71],"r":8},"gs_7#5(#9)-69":{"v":[56,60,66,71,76],"r":8},"gs_7#5(#9)-90":{"v":[60,66,71,76,80],"r":8},"gs_7#5(\u266d9)-34":{"v":[56,66,72,76,81],"r":8},"gs_7#5(\u266d9)-64":{"v":[56,60,66,69,76],"r":8},"gs_7#5(\u266d9)-88":{"v":[60,66,69,76,80],"r":8},"gs_7#5-105":{"v":[54,60,64,68,72],"r":8},"gs_7#5-27":{"v":[56,66,72,76],"r":8},"gs_7#9-109":{"v":[54,60,63,68,71],"r":8},"gs_7#9-35":{"v":[44,54,60,63,71],"r":8},"gs_7#9-67":{"v":[56,60,66,71],"r":8},"gs_7#9-68":{"v":[56,60,66,71,75],"r":8},"gs_7#9-89":{"v":[60,66,71,75,80],"r":8},"gs_7-17":{"v":[56,66,72,75],"r":8},"gs_7-51":{"v":[56,60,66,75],"r":8},"gs_7\u266d5-29":{"v":[56,66,72,74],"r":8},"gs_7\u266d9(\u266d5)-65":{"v":[56,60,66,69,74],"r":8},"gs_7\u266d9-107":{"v":[54,60,63,69,75],"r":8},"gs_7\u266d9-32":{"v":[56,66,72,75,81],"r":8},"gs_7\u266d9-62":{"v":[56,60,66,69,75],"r":8},"gs_7\u266d9-86":{"v":[60,66,69,75,80],"r":8},"gs_9#5(\u266d5)-112":{"v":[54,60,64,70,74],"r":8},"gs_9#5-28":{"v":[56,66,72,76,82],"r":8},"gs_9#5-59":{"v":[56,60,66,70,76],"r":8},"gs_9#5-83":{"v":[60,66,70,76,80],"r":8},"gs_9-19":{"v":[56,66,72,75,82],"r":8},"gs_9-52":{"v":[56,60,66,70,75],"r":8},"gs_9-78":{"v":[60,66,70,75,80],"r":8},"gs_9/11-99":{"v":[54,59,63,70,73],"r":8},"gs_9\u266d5-30":{"v":[56,66,72,74,82],"r":8},"gs_9\u266d5-60":{"v":[56,60,66,70,74],"r":8},"gs_9\u266d5-84":{"v":[60,66,70,74,80],"r":8},"gs_M7#11-22":{"v":[56,67,72,74],"r":8},"gs_M7#11-55":{"v":[56,60,67,70,74],"r":8},"gs_M7(add#11)-24":{"v":[56,67,72,74,82],"r":8},"gs_M7(add#11/6)-23":{"v":[56,67,72,74,77],"r":8},"gs_M7(add#11/6)-56":{"v":[56,60,67,70,74,77],"r":8},"gs_M7(add6)-1":{"v":[56,67,72,77],"r":8},"gs_M7(add6/9)-3":{"v":[56,67,72,77,82],"r":8},"gs_M7-0":{"v":[56,67,72,75],"r":8},"gs_M7-39":{"v":[56,60,67,75],"r":8},"gs_M9(add6)-41":{"v":[56,60,67,70,77],"r":8},"gs_M9(add6)-72":{"v":[60,65,70,75,79],"r":8},"gs_M9(add6)-93":{"v":[55,60,65,70,75],"r":8},"gs_M9-2":{"v":[56,67,72,75,82],"r":8},"gs_M9-40":{"v":[56,60,67,70,75],"r":8},"gs_dim-102":{"v":[53,59,62,68,74],"r":8},"gs_dim-113":{"v":[53,59,62,68,76],"r":8},"gs_dim-21":{"v":[56,65,71,74],"r":8},"gs_dim-37":{"v":[56,65,71,76],"r":8},"gs_dim-38":{"v":[56,65,71,74,79],"r":8},"gs_dim-54":{"v":[56,59,65,74],"r":8},"gs_dim-70":{"v":[56,59,65,70,74],"r":8},"gs_dim-80":{"v":[59,65,68,74,80],"r":8},"gs_dim-92":{"v":[59,65,68,74,79],"r":8},"gs_m(Maj7)-10":{"v":[56,67,71,75],"r":8},"gs_m(Maj7)-11":{"v":[56,63,71,79],"r":8},"gs_m(Maj7)-44":{"v":[56,59,67,75],"r":8},"gs_m(add9)(Maj7)-12":{"v":[56,67,71,75,82],"r":8},"gs_m(add9)(Maj7)-45":{"v":[56,59,67,70,75],"r":8},"gs_m11-16":{"v":[56,66,71,73],"r":8},"gs_m11-49":{"v":[56,59,66,70,73],"r":8},"gs_m11-50":{"v":[56,61,66,71,75],"r":8},"gs_m11-77":{"v":[59,63,66,68,70,73],"r":8},"gs_m11-98":{"v":[54,59,63,68,73],"r":8},"gs_m11\u266d5-104":{"v":[50,56,61,66,71],"r":8},"gs_m6(Maj7)-74":{"v":[59,65,70,75,79],"r":8},"gs_m6-6":{"v":[56,65,71,75],"r":8},"gs_m6-7":{"v":[56,63,71,77],"r":8},"gs_m6/9(Maj7)-95":{"v":[53,59,63,67,70],"r":8},"gs_m6/9-43":{"v":[56,59,65,70,75],"r":8},"gs_m6/9-73":{"v":[59,65,70,75,80],"r":8},"gs_m6/9-8":{"v":[44,51,59,65,70],"r":8},"gs_m6/9-9":{"v":[44,53,59,63,70],"r":8},"gs_m7-13":{"v":[56,66,71,75],"r":8},"gs_m7-14":{"v":[56,66,71,75,80],"r":8},"gs_m7-46":{"v":[56,59,66,75],"r":8},"gs_m7-47":{"v":[56,59,66,68,75],"r":8},"gs_m7-75":{"v":[59,66,68,75,80],"r":8},"gs_m7-96":{"v":[54,59,63,68,75],"r":8},"gs_m7\u266d5-103":{"v":[50,56,59,66,71],"r":8},"gs_m7\u266d5-25":{"v":[56,66,71,74],"r":8},"gs_m7\u266d5-26":{"v":[56,66,71,74,80],"r":8},"gs_m7\u266d5-57":{"v":[56,59,66,74],"r":8},"gs_m7\u266d5-58":{"v":[56,59,66,68,74],"r":8},"gs_m7\u266d5-81":{"v":[56,62,66,71,78],"r":8},"gs_m9(add6)-94":{"v":[53,59,63,70,75],"r":8},"gs_m9-15":{"v":[44,54,59,63,70],"r":8},"gs_m9-48":{"v":[56,59,66,70,75],"r":8},"gs_m9-76":{"v":[59,66,70,75,80],"r":8},"gs_m9-97":{"v":[54,59,63,70,75],"r":8},"gs_m\u266d5-82":{"v":[56,62,66,73,78],"r":8},"g_Quintal-0":{"v":[55,62,69,76],"r":7}};

function lookupChordVoicing(chordData) {
    const entry = CHORD_DB[chordData];
    if (entry && Array.isArray(entry.v) && entry.v.length > 0) {
        return entry.v;
    }
    return null;
}

/**
 * Many different clients write to a room (Dashboard, NotesChordScales, ...)
 * and not all of them update chordInfo when they update chordData. A stale
 * chordInfo from an earlier session must be ignored, or the device plays the
 * same old chord forever. chordInfo is only trusted when its id matches the
 * current chordData.
 */
function chordInfoMatches(doc, chordData) {
    try {
        const id = extractFieldValue(doc.fields.chordInfo.mapValue.fields.id);
        return typeof id === 'string' && id === chordData;
    } catch (e) {
        return false;
    }
}

/**
 * Dedup key for the exact voicing carried by chordInfo (null when the doc
 * has no matching chordInfo). Lets applyHarmonyState re-apply a chord whose
 * id is unchanged but whose exact voicing changed (Dashboard custom-chord
 * re-voicing; the local source's per-song exact voicings under a reused
 * display symbol like "G").
 */
function chordVoicingKey(doc, chordData) {
    if (!chordInfoMatches(doc, chordData)) return null;
    const v = extractChordInfoVoicing(doc);
    return v ? v.join(',') : null;
}

/**
 * Resolve the MIDI voicing for the current chord.
 * Priority: room's chordInfo.voicing IF it matches chordData (exact, supports
 *           custom chords)
 *           → inlined chord DB voicing
 *           → null (display-only)
 */
function resolveChordNotes(doc, chordData) {
    if (chordInfoMatches(doc, chordData)) {
        const chordInfoVoicing = extractChordInfoVoicing(doc);
        if (chordInfoVoicing) return chordInfoVoicing;
    } else if (doc.fields && doc.fields.chordInfo) {
        maxApi.post(`Stale chordInfo ignored (id != "${chordData}"); using chord DB`);
    }
    return lookupChordVoicing(chordData);
}

/**
 * Resolve the pitch class (0-11) of the current chord's root.
 * Priority: chordInfo.root (if chordInfo matches chordData)
 *           → inlined chord DB root
 *           → chord symbol prefix ("a_m7-13" → 9)
 */
function resolveChordRoot(doc, chordData) {
    if (chordInfoMatches(doc, chordData)) {
        const infoRoot = extractChordInfoRoot(doc);
        if (infoRoot !== null) return infoRoot;
    }
    const entry = CHORD_DB[chordData];
    if (entry && typeof entry.r === 'number') return entry.r;
    if (typeof chordData === 'string') {
        const underscoreIndex = chordData.indexOf('_');
        if (underscoreIndex > 0) {
            const root = ROOT_TO_MIDI[chordData.substring(0, underscoreIndex).toLowerCase()];
            if (root !== undefined) return root;
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Stack White MIDI Instrument
//
// Ported from Tonalign (Source/PluginProcessor.cpp):
//   - getWhiteKeyIndex        (:399-427)  white-key indexing, black keys -> -1
//   - getWhiteKeyStackedMidiNote (:429-465)  degree = index % len, +12/cycle
//   - note bookkeeping        (:245-278)  NoteMapping{original,remapped,ch,vel}
//   - checkUpdateNoteMappings (:287-299)  remap held notes on harmony change
//                                         (Interrupt behavior, always on here)
//
// Documented deviation: Tonalign anchors white-key index 0 at MIDI 0. The
// Bridge re-anchors so input C4 (MIDI 60) always plays palette[0], and the
// palette itself is voiced near C4 (spec: "normalize first note around 60").
// ---------------------------------------------------------------------------

// Tonalign pcToWhiteKey: white keys C D E F G A B -> 0..6, black keys -> -1
const PC_TO_WHITE_KEY = [0, -1, 1, -1, 2, 3, -1, 4, -1, 5, -1, 6];

// Total white-key index (octave * 7 + position), or -1 for black keys
function whiteKeyIndex(midiNote) {
    const wk = PC_TO_WHITE_KEY[((midiNote % 12) + 12) % 12];
    if (wk < 0) return -1;  // black key - blocked (Tonalign behavior)
    return Math.floor(midiNote / 12) * 7 + wk;
}

const WK_C4 = whiteKeyIndex(60);  // input C4 = palette position 0

// Place a pitch class in the octave nearest C3 (result in 42-53)
function placeNear48(pc) {
    const p = ((pc % 12) + 12) % 12;
    return p <= 5 ? 48 + p : 36 + p;
}

/**
 * Palette from pitch classes placed in a fixed one-octave window starting at
 * `base` (a C), sorted ascending. Anchored at C (NOT the root) so parsimonious
 * harmony changes move as few keys as possible: pitch classes shared between
 * consecutive chords/scales stay on the same keys; only the changed tones
 * move — and the register NEVER jumps between chords (Aug 12, #25: the old
 * root-position chord palette had an F/F# seam that threw the hand around by
 * up to an octave, e.g. moorland's G Quintal vs Em6/9).
 * Chords use base 48 (C3-B3), scales base 60 (C4-B4).
 */
function paletteFromWindow(pcs, base) {
    if (!pcs || pcs.length === 0) return null;
    const uniq = [...new Set(pcs.map(pc => ((pc % 12) + 12) % 12))].sort((a, b) => a - b);
    return uniq.map(pc => base + pc);
}

/**
 * Root-mode fifth: interval above the root of the chord tone nearest a
 * perfect fifth (7 semitones). Ties pick the higher tone (root+8 over the
 * root+6 tritone). 0 (the root itself) if the chord has no other tones.
 */
function fifthInterval(rootPc, chordPcs) {
    if (!chordPcs || chordPcs.length === 0) return 0;
    let best = null;
    for (const pc of new Set(chordPcs.map(p => ((p % 12) + 12) % 12))) {
        const iv = ((pc - rootPc) + 12) % 12;
        if (iv === 0) continue;
        if (best === null || Math.abs(iv - 7) < Math.abs(best - 7) ||
            (Math.abs(iv - 7) === Math.abs(best - 7) && iv > best)) best = iv;
    }
    return best === null ? 0 : best;
}

/**
 * The palette for this device's NoteSource, from current harmony state.
 * null = nothing playable (no harmony yet, or display-only chord).
 */
function currentPalette() {
    switch (noteSource) {
        case 1: {  // Root: A S D = root (near C2), F G H = fifth, J K L = root +12
            // (Aug 12 register fix, lalork-bridge#25: was -24 / near C1 — too low.)
            // Slash chords: the external bass pc (sent with the chord) replaces
            // the chord root — the bass part plays the written bass note.
            const rootPc = currentExternalBassPc !== null ? currentExternalBassPc : currentChordRoot;
            if (rootPc === null) return null;
            const r = placeNear48(rootPc) - 12;
            const f = r + fifthInterval(rootPc,
                currentChordNotes ? currentChordNotes.map(n => n % 12) : null);
            return [r, r, r, f, f, f];
        }
        case 2:  // Scale: scale tones in a fixed C4-B4 window, sorted
            return currentScalePcs ? paletteFromWindow(currentScalePcs, 60) : null;
        default: // Chord: chord tones in a fixed C3-B3 window, sorted
            return currentChordNotes
                ? paletteFromWindow(currentChordNotes.map(n => n % 12), 48)
                : null;
    }
}

/**
 * Map an incoming MIDI pitch to an output pitch (Tonalign Stack White,
 * re-anchored at C4). Returns -1 for blocked input (black key, no palette,
 * or out of MIDI range).
 */
function mapInputToOutput(inputPitch) {
    const wk = whiteKeyIndex(inputPitch);
    if (wk < 0) return -1;
    const palette = currentPalette();
    if (!palette) return -1;
    const rel = wk - WK_C4;
    const len = palette.length;
    let out;
    if (len === 1) {
        // Single-note palette: every white key in a row plays the same note;
        // each row up/down shifts an octave. (An octave-per-key mapping would
        // leave most of the keyboard outside MIDI range.)
        out = palette[0] + 12 * Math.floor(rel / 7);
    } else {
        const degree = ((rel % len) + len) % len;
        out = palette[degree] + 12 * Math.floor(rel / len);
    }
    return (out >= 0 && out <= 127) ? out : -1;
}

function sendMidi(pitch, velocity) {
    maxApi.outlet('midiNote', pitch, velocity);
}

// Is this output pitch held by any active mapping?
function outputInUse(pitch) {
    return activeNotes.some(n => n.outputPitch === pitch);
}

function noteOn(inputPitch, velocity, channel) {
    // Retriggered input without a note-off: release the old mapping first
    noteOff(inputPitch, channel);
    const out = mapInputToOutput(inputPitch);
    if (out < 0) return;  // blocked - no output; its note-off will be dropped
    if (!outputInUse(out)) sendMidi(out, velocity);  // refcount: no duplicate note-ons
    activeNotes.push({ inputPitch, outputPitch: out, velocity, channel });
}

function noteOff(inputPitch, channel) {
    for (let i = 0; i < activeNotes.length; i++) {
        const n = activeNotes[i];
        if (n.inputPitch === inputPitch && n.channel === channel) {
            activeNotes.splice(i, 1);
            // refcount: only silence the output when no other input holds it
            if (!outputInUse(n.outputPitch)) sendMidi(n.outputPitch, 0);
            return;
        }
    }
    // Untracked note-off (input was blocked at note-on) - drop it, like Tonalign
}

/**
 * Harmony or NoteSource changed while notes are held: re-pitch every held
 * input against the new palette (Tonalign checkUpdateNoteMappings, Interrupt
 * always on). Note-offs are emitted before note-ons; outputs that survive
 * unchanged are left sounding (no duplicate note-ons, no orphaned note-offs).
 */
function remapActiveNotes() {
    if (activeNotes.length === 0) return;
    const oldSounding = new Set(activeNotes.map(n => n.outputPitch));
    const next = [];
    for (const n of activeNotes) {
        const out = mapInputToOutput(n.inputPitch);
        // out < 0: input no longer playable (palette gone) - drop the mapping
        if (out >= 0) next.push({ inputPitch: n.inputPitch, outputPitch: out, velocity: n.velocity, channel: n.channel });
    }
    const newSounding = new Set(next.map(n => n.outputPitch));
    for (const p of oldSounding) {
        if (!newSounding.has(p)) sendMidi(p, 0);   // note-off first (Tonalign order)
    }
    const sent = new Set();
    for (const n of next) {
        const p = n.outputPitch;
        if (oldSounding.has(p) || sent.has(p)) continue;
        sendMidi(p, n.velocity);
        sent.add(p);
    }
    activeNotes = next;
}

// Release everything: note-offs for all sounding outputs, clear bookkeeping
function flushAllNotes() {
    const sounding = new Set(activeNotes.map(n => n.outputPitch));
    for (const p of sounding) sendMidi(p, 0);
    activeNotes = [];
}

// ---------------------------------------------------------------------------
// Firestore REST API
// ---------------------------------------------------------------------------

function buildFirestoreUrl(docId) {
    if (!docId) return null;
    return `https://firestore.googleapis.com/v1/projects/${config.projectId}/databases/(default)/documents/rooms/${docId}`;
}

function buildQueryUrl() {
    return `https://firestore.googleapis.com/v1/projects/${config.projectId}/databases/(default)/documents:runQuery`;
}

// Reuse one TLS connection across polls. Without keep-alive, every 0.5s poll
// does a fresh TCP + TLS handshake in the same event loop that maps notes —
// a twice-a-second latency spike on played MIDI (Aug 12).
const keepAliveAgent = new https.Agent({ keepAlive: true });

function httpGet(url) {
    return new Promise((resolve, reject) => {
        https.get(url, { agent: keepAliveAgent }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve({ status: res.statusCode, data }));
        }).on('error', reject);
    });
}

function httpPost(url, body) {
    return new Promise((resolve, reject) => {
        const urlObj = new URL(url);
        const options = {
            hostname: urlObj.hostname,
            path: urlObj.pathname + urlObj.search,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            agent: keepAliveAgent
        };
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve({ status: res.statusCode, data }));
        });
        req.on('error', reject);
        req.write(JSON.stringify(body));
        req.end();
    });
}

// Lobby: cached list of rooms [{ id, name, updated }], most recent first
let roomList = [];

function buildRoomListUrl() {
    return `https://firestore.googleapis.com/v1/projects/${config.projectId}/databases/(default)/documents/rooms?pageSize=300&mask.fieldPaths=roomName`;
}

async function fetchRoomList() {
    const res = await httpGet(buildRoomListUrl());
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    const docs = JSON.parse(res.data).documents || [];
    const list = docs.map(d => {
        const id = d.name.split('/').pop();
        let name = id;
        try {
            const n = d.fields.roomName.stringValue;
            if (n) name = n;
        } catch (e) { /* no roomName field */ }
        return { id, name, updated: d.updateTime || '' };
    });
    list.sort((a, b) => (a.updated < b.updated ? 1 : -1));
    roomList = list;
    return list;
}

async function resolveRoomId(slugOrId) {
    // 1. Try direct document ID lookup
    const directUrl = buildFirestoreUrl(slugOrId);
    const directRes = await httpGet(directUrl);
    if (directRes.status === 200) {
        return slugOrId;
    }

    // 2. Query by slug field
    const queryBody = {
        structuredQuery: {
            from: [{ collectionId: 'rooms' }],
            where: {
                fieldFilter: {
                    field: { fieldPath: 'slug' },
                    op: 'EQUAL',
                    value: { stringValue: slugOrId }
                }
            },
            limit: 1
        }
    };
    const queryRes = await httpPost(buildQueryUrl(), queryBody);
    if (queryRes.status === 200) {
        try {
            const results = JSON.parse(queryRes.data);
            if (results.length > 0 && results[0].document) {
                // Extract doc ID from document name path
                const docName = results[0].document.name;
                const docId = docName.split('/').pop();
                return docId;
            }
        } catch (e) {
            // Query failed, fall through
        }
    }

    // 3. Match by roomName (case-insensitive) against the room list, so users
    // can type/paste the ensemble name shown in the Rehearse/NCS apps.
    // Most recently updated room wins on duplicate names.
    try {
        const list = await fetchRoomList();
        const target = slugOrId.trim().toLowerCase();
        const match = list.find(r => r.name.trim().toLowerCase() === target);
        if (match) {
            return match.id;
        }
    } catch (e) {
        // List failed, fall through
    }

    return null;
}

async function fetchRoomDocument() {
    if (!config.roomCode) {
        throw new Error('No room code set');
    }

    // Resolve slug to doc ID on first call or if room changed
    if (!config.resolvedDocId) {
        config.resolvedDocId = await resolveRoomId(config.roomCode);
        if (!config.resolvedDocId) {
            throw new Error(`Room "${config.roomCode}" not found`);
        }
        maxApi.post(`Resolved room "${config.roomCode}" to doc ID "${config.resolvedDocId}"`);
    }

    const url = buildFirestoreUrl(config.resolvedDocId);
    const res = await httpGet(url);

    if (res.status === 200) {
        return JSON.parse(res.data);
    } else if (res.status === 404) {
        // Room was deleted? Clear cache and retry resolution next poll
        config.resolvedDocId = null;
        throw new Error(`Room "${config.roomCode}" not found`);
    } else {
        throw new Error(`HTTP ${res.status}`);
    }
}

/**
 * Extract a field value from Firestore REST response
 * Firestore wraps values: { "integerValue": "120" } or { "stringValue": "foo" }
 */
function extractFieldValue(field) {
    if (!field) return null;
    if (field.integerValue !== undefined) return parseInt(field.integerValue, 10);
    if (field.doubleValue !== undefined) return parseFloat(field.doubleValue);
    if (field.stringValue !== undefined) return field.stringValue;
    if (field.booleanValue !== undefined) return field.booleanValue;
    return null;
}

function extractBpm(doc) {
    const fields = doc.fields;
    if (!fields || !fields.bpm) return null;
    return extractFieldValue(fields.bpm);
}

function extractScaleData(doc) {
    const fields = doc.fields;
    if (!fields || !fields.scaleData) return null;
    return extractFieldValue(fields.scaleData);
}

function extractChordData(doc) {
    const fields = doc.fields;
    if (!fields || !fields.chordData) return null;
    return extractFieldValue(fields.chordData);
}

/**
 * Extract chordInfo.voicing (array of absolute MIDI notes) from the room doc.
 * Written by Dashboard "Harmony Payload v2" alongside chordData.
 */
function extractChordInfoVoicing(doc) {
    try {
        const values = doc.fields.chordInfo.mapValue.fields.voicing.arrayValue.values;
        const notes = values
            .map(v => extractFieldValue(v))
            .filter(n => typeof n === 'number' && n >= 0 && n <= 127);
        return notes.length > 0 ? notes : null;
    } catch (e) {
        return null;
    }
}

/**
 * Extract chordInfo.root (pitch class 0-11) from the room doc, if present.
 */
function extractChordInfoRoot(doc) {
    try {
        const root = extractFieldValue(doc.fields.chordInfo.mapValue.fields.root);
        if (typeof root === 'number' && root >= 0 && root <= 11) return root;
        return null;
    } catch (e) {
        return null;
    }
}

/**
 * Extract anticipationMs (downbeat hold, lalork#17) from the room doc.
 * Rooms running the downbeat contract broadcast harmony this many ms ahead
 * of the musical downbeat (rehearse stamps 2000 on la-laptop-orchestra).
 * 0 (instant apply, the old behavior) when absent or invalid; clamped to 10s.
 */
function extractAnticipationMs(doc) {
    const fields = doc.fields;
    if (!fields || !fields.anticipationMs) return 0;
    const v = extractFieldValue(fields.anticipationMs);
    if (typeof v !== 'number' || !isFinite(v) || v <= 0) return 0;
    return Math.min(v, 10000);
}

// ---------------------------------------------------------------------------
// Downbeat hold (lalork-bridge#32)
//
// The conductor broadcasts each harmony change anticipationMs BEFORE its
// downbeat; every receiver (enter, Ensemble Jammer, this bridge) holds the
// change that long after arrival, so the chord lands on the downbeat
// everywhere at once. The hold is a property of the ROOM (read from the doc
// each poll), not of this device or its Rehearsal/Performance mode — every
// bridge instance in an ensemble behaves identically with nothing to tune
// per machine. Rooms without anticipationMs (casual Dashboard jams) apply
// instantly, exactly as before.
// ---------------------------------------------------------------------------

// Pending hold timers; cleared on disconnect/room switch so a held change
// never lands after the room changed underneath it.
let holdTimers = [];

function scheduleApply(delayMs, fn) {
    if (!(delayMs > 0)) { fn(); return; }
    const myGeneration = connectionGeneration;
    const timer = setTimeout(() => {
        holdTimers = holdTimers.filter(t => t !== timer);
        if (myGeneration !== connectionGeneration) return;  // stale (room switched)
        fn();
    }, delayMs);
    holdTimers.push(timer);
}

function clearHoldTimers() {
    for (const t of holdTimers) clearTimeout(t);
    holdTimers = [];
}

// ---------------------------------------------------------------------------
// Shared Harmony Application
// ---------------------------------------------------------------------------

/**
 * Apply a harmony update to Ableton + the Stack White instrument. Both the
 * Firestore poll and the local harmony source call this, so the two sources
 * share one code path and one dedup / current-state model.
 *
 * update: { bpm?, scaleData?, chordData?, externalBassPc? }
 *   - field absent (undefined): no change
 *   - scaleData/chordData null: explicit clear (local source only; the
 *     Firestore path converts absent fields to undefined, never null)
 *   - externalBassPc: slash-chord bass pc, chord-scoped — applies only when
 *     sent alongside chordData and resets on the next chord without one
 * doc: Firestore room doc for chordInfo voicing resolution. The local source
 *      passes a doc synthesized from its patch's chordInfo, or {} without
 *      one — resolution then falls through to the inlined chord DB and the
 *      chord-symbol prefix, exactly like a room without chordInfo.
 * holdMs: downbeat hold in ms (0 = instant; local updates are real-time).
 */
function applyHarmonyState(update, doc, holdMs) {
    // --- BPM ---
    if (update.bpm !== undefined && update.bpm !== null && update.bpm !== lastBpm) {
        lastBpm = update.bpm;
        maxApi.outlet('bpm', update.bpm);
        maxApi.post(`BPM: ${update.bpm}`);
    }

    // --- Scale Data → Direct to Ableton Scale Awareness ---
    // Dedup (lastScaleData / lastChordData) happens at RECEIPT so the 500ms
    // poll doesn't re-schedule the same change while it waits out the hold.
    // A custom / microtonal scale (scaleInfo) resolves to its stand-in; its
    // pitch classes join the dedup key so an edited scale with an unchanged
    // id re-applies. Standard scales: standInSource and the key stay null.
    const standInSource = typeof update.scaleData === 'string'
        ? extractStandInSource(doc, update.scaleData) : null;
    const scalePcsKey = standInSource ? standInSource.pitchClasses.join(',') : null;
    if (update.scaleData === null) {
        if (lastScaleData !== null) {
            lastScaleData = null;
            lastScalePcsKey = null;
            scheduleApply(holdMs, () => {
                maxApi.outlet('rootName', '');   // clear scale root display
                maxApi.outlet('scaleClass', ''); // clear scale class display
                currentScalePcs = null;
                remapActiveNotes();  // Scale palette gone: held scale notes release
                maxApi.post('Scale cleared');
            });
        }
    } else if (update.scaleData !== undefined &&
               (update.scaleData !== lastScaleData || scalePcsKey !== lastScalePcsKey)) {
        lastScaleData = update.scaleData;
        lastScalePcsKey = scalePcsKey;
        // No stand-in: a custom scale changes nothing in Live (as before); a
        // standard id carrying microtonal pitches still applies by its id.
        const parsed = standInSource
            ? (resolveStandInScale(standInSource) ||
               (standInSource.isCustom ? null : parseScaleData(update.scaleData)))
            : parseScaleData(update.scaleData);

        if (parsed) scheduleApply(holdMs, () => {
            // Send root_note for live.object (0-11)
            maxApi.outlet('rootNote', parsed.root);

            // Send display info (Scale Navigator vocabulary)
            maxApi.outlet('rootName', parsed.rootName);
            const display = SCALE_CLASS_DISPLAY[parsed.scaleClass] || parsed.scaleClass;
            maxApi.outlet('scaleClass', display);

            // Send scale_name for live.object (exact Ableton string)
            maxApi.outlet('scaleName', parsed.abletonScaleName);
            const approx = parsed.scaleClass === 'hexatonic' ? ' (superset approximation)' : '';
            if (parsed.standInFor !== undefined) {
                const bent = parsed.bent.length
                    ? `; bent keys: ${parsed.bent.map(b => `${ROOT_NAMES[b.key]} ${b.cents > 0 ? '+' : ''}${b.cents}c`).join(', ')}`
                    : '';
                const leftOut = parsed.leftOut.length ? `; left out (no free key): ${parsed.leftOut.join(' ')}` : '';
                maxApi.post(`Scale: "${parsed.standInFor}" → stand-in ${parsed.rootName} ${display} → Ableton ${parsed.abletonScaleName}${approx}${bent}${leftOut}`);
            } else {
                maxApi.post(`Scale: ${parsed.rootName} ${display} → Ableton ${parsed.abletonScaleName}${approx}`);
            }

            // Cache scale pitch classes + root for the Scale palette
            const intervals = SCALE_CLASS_INTERVALS[parsed.scaleClass];
            currentScalePcs = intervals
                ? intervals.map(iv => (parsed.root + iv) % 12).sort((a, b) => a - b)
                : null;
            remapActiveNotes();  // re-pitch held notes against the new scale
        });
    }

    // --- Chord Data → display + MIDI notes into the track ---
    if (update.chordData === null) {
        if (lastChordData !== null) {
            lastChordData = null;
            lastChordVoicingKey = null;
            lastChordBassPc = null;
            scheduleApply(holdMs, () => {
                maxApi.outlet('chord', '');      // clear chord display
                currentChordNotes = null;
                currentChordRoot = null;
                currentExternalBassPc = null;
                remapActiveNotes();  // Chord/Root palettes gone: held notes release
                maxApi.post('Chord cleared');
            });
        }
    } else if (update.chordData !== undefined) {
        // Dedup on (id, voicing, bass) — not id alone: an unchanged id can
        // arrive with a NEW exact voicing (Dashboard custom-chord re-voicing;
        // local songs reusing a display symbol like "G") or a NEW slash bass,
        // and must re-apply. Identical triples stay deduped so the 500ms poll
        // doesn't re-apply while a downbeat hold is pending.
        const voicingKey = chordVoicingKey(doc, update.chordData);
        const bassPc = update.externalBassPc === undefined ? null : update.externalBassPc;
        if (update.chordData !== lastChordData || voicingKey !== lastChordVoicingKey ||
            bassPc !== lastChordBassPc) {
            lastChordData = update.chordData;
            lastChordVoicingKey = voicingKey;
            lastChordBassPc = bassPc;
            scheduleApply(holdMs, () => {
                maxApi.outlet('chord', update.chordData);

                currentChordNotes = resolveChordNotes(doc, update.chordData);
                currentChordRoot = resolveChordRoot(doc, update.chordData);
                // Chord-scoped slash bass: set only when sent with this chord
                currentExternalBassPc = bassPc;
                remapActiveNotes();  // re-pitch held notes against the new chord
                if (currentChordNotes) {
                    maxApi.post(`Chord: ${update.chordData} → pcs [${currentChordNotes.map(n => n % 12).join(' ')}]`);
                } else {
                    maxApi.post(`Chord: ${update.chordData} (no voicing found, display only)`);
                }
            });
        }
    }
}

// ---------------------------------------------------------------------------
// Polling Logic
// ---------------------------------------------------------------------------

async function poll() {
    if (!config.enabled || !config.roomCode) return;

    // Capture generation before async work to detect stale callbacks
    const myGeneration = connectionGeneration;

    try {
        const doc = await fetchRoomDocument();

        // Check if connection changed while we were waiting
        if (myGeneration !== connectionGeneration) {
            maxApi.post('Poll result discarded (connection changed)');
            return;
        }

        // --- Harmony (shared application path with the local source) ---
        // extract* return null for ABSENT fields; absent means "no change"
        // on the Firestore path, so nulls become undefined here (only the
        // local source carries explicit null clears). Downbeat hold: apply
        // harmony changes holdMs after arrival (0 = instant, for rooms
        // without the field).
        const bpm = extractBpm(doc);
        const scaleData = extractScaleData(doc);
        const chordData = extractChordData(doc);
        applyHarmonyState({
            bpm: bpm === null ? undefined : bpm,
            scaleData: scaleData === null ? undefined : scaleData,
            chordData: chordData === null ? undefined : chordData
        }, doc, extractAnticipationMs(doc));

        setStatus('connected');
        // Announce the effective room (deduped) so every instance's room field
        // and banner reflect the room this device is actually polling (#27)
        emitRoomcode(config.displayName || config.roomCode);
    } catch (err) {
        // Check if connection changed while we were waiting
        if (myGeneration !== connectionGeneration) {
            maxApi.post('Poll error discarded (connection changed)');
            return;
        }
        setStatus('error');
        maxApi.post(`Error: ${err.message}`);
    }
}

function startPolling() {
    stopPolling();
    if (config.roomCode) {
        // Increment generation for the new connection
        connectionGeneration++;
        config.enabled = true;
        activeSource = 'firestore';   // explicit room/connect wins over local
        setStatus('ready');  // banner shows "connecting..." until first poll lands
        poll();  // Immediate first poll
        pollTimer = setInterval(poll, config.pollInterval);
        maxApi.post(`Polling room "${config.roomCode}" every ${config.pollInterval}ms`);
    }
}

function stopPolling() {
    // Increment generation to invalidate any in-flight async poll callbacks
    connectionGeneration++;

    config.enabled = false;
    activeSource = 'idle';
    if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
    }
    clearHoldTimers();  // held harmony must not land after the room changed
    flushAllNotes();
    currentChordNotes = null;
    currentChordRoot = null;
    currentExternalBassPc = null;
    currentScalePcs = null;
    lastBpm = null;
    lastScaleData = null;
    lastScalePcsKey = null;
    lastChordData = null;
    lastChordVoicingKey = null;
    lastChordBassPc = null;

    // Output clear values so the patch can reset displays.
    // NOTE: roomcode is NOT cleared here — startPolling() calls stopPolling()
    // on every room switch, and blanking the room field mid-switch would wipe
    // the code the user just typed. Genuine clears (room '', disconnect) emit
    // the empty roomcode themselves.
    maxApi.outlet('bpm', 120);      // default BPM
    maxApi.outlet('rootName', '');  // clear scale root
    maxApi.outlet('scaleClass', ''); // clear scale class
    maxApi.outlet('chord', '');     // clear chord
}

// ---------------------------------------------------------------------------
// Local Harmony Source (offline path — no internet, no Firestore)
//
// A loopback-only HTTP endpoint (Node built-in http, bound to 127.0.0.1)
// accepting the same room vocabulary the Firestore poll reads:
//
//   POST /harmony   {"bpm":120,"scaleData":"c_diatonic","chordData":"c_7-17"}
//
// Fields are optional (partial updates); scaleData/chordData may be explicit
// null to clear. chordInfo {id, root, voicing} carries the chord's EXACT
// notes (id must equal the chordData in the same patch, mirroring the
// Firestore stale-protection rule) — without it, voicings fall back to the
// inlined CHORD_DB. externalBassPc (0-11) is the slash-chord bass: the Root
// palette plays it instead of the chord root, scoped to the chordData sent
// with it. Feeder: the Flex Data adapter's local sink (PDF2PDF → MIDI 2.0
// Flex Data → decoder/mapper → this endpoint).
//
// Precedence: a valid local update pauses Firestore polling (in-flight poll
// results are invalidated via connectionGeneration); an explicit room /
// connect message switches back to Firestore. Last explicit action wins.
//
// Many instances, one listener: every instance tries to bind the port at
// script load; the winner ("leader") accepts POSTs, validates, and
// re-broadcasts each valid patch to ALL instances — itself included — as
// base64 JSON via outlet 'localpatch' → send lalork-localpatch → every
// instance's receive → prepend localpatch → its own 'localpatch' handler
// (same idiom as lalork-room: the sender applies via its own receive, so
// there is one application code path and consistent ordering everywhere).
// Losers follow the broadcast and quietly retry the bind every 2s, so if
// the leader device is deleted another instance takes over; the adapter's
// sink recovers on its next write.
// ---------------------------------------------------------------------------

const LOCAL_PORT_DEFAULT = 8767;   // 8765 = PDF2PDF WS, 8766 = ump-listen WS
const LOCAL_RETRY_MS = 2000;       // follower bind-retry interval (leader takeover)
const LOCAL_BODY_LIMIT = 4096;     // harmony patches are tiny
const LOCAL_FIELDS = ['bpm', 'scaleData', 'chordData', 'chordInfo', 'externalBassPc'];

// CORS: only pages served from this machine may POST from a browser. The
// adapter page runs at http://localhost:5173; reflecting only local origins
// means a random web page cannot drive this endpoint cross-origin (its
// application/json preflight fails, and simple-request fallbacks are
// rejected by the Content-Type check below).
const LOCAL_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

let localServer = null;
let localPort = 0;                 // 0 = not listening
let localRetryTimer = null;        // follower's pending bind retry
let localFollowerAnnounced = false; // one follower announcement per episode

function corsHeaders(req) {
    const origin = req.headers.origin;
    if (origin && LOCAL_ORIGIN_RE.test(origin)) {
        return { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' };
    }
    return {};
}

/**
 * Validate a local harmony body. Returns { patch } (only known-good fields)
 * or { error } describing the first rejected field. Strict on unknown field
 * names so vocabulary mistakes (e.g. sending scaleKey instead of scaleData)
 * fail loudly instead of silently doing nothing.
 */
function validateLocalPatch(raw) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return { error: 'body must be a JSON object' };
    }
    const unknown = Object.keys(raw).filter(k => LOCAL_FIELDS.indexOf(k) === -1);
    if (unknown.length > 0) {
        return { error: `unknown field(s): ${unknown.join(', ')} (accepted: ${LOCAL_FIELDS.join(', ')})` };
    }
    const patch = {};
    if ('bpm' in raw) {
        const bpm = raw.bpm;
        if (bpm === null) {
            return { error: 'bpm has no clear semantics; omit the field instead of sending null' };
        }
        if (typeof bpm !== 'number' || !isFinite(bpm) || bpm < 20 || bpm > 400) {
            return { error: 'bpm must be a finite number between 20 and 400' };
        }
        patch.bpm = bpm;
    }
    if ('scaleData' in raw) {
        const s = raw.scaleData;
        if (s === null) {
            patch.scaleData = null;
        } else if (typeof s !== 'string' || s.length === 0 || s.length > 64 || !parseScaleData(s)) {
            return { error: `scaleData must be null or a valid scale token (e.g. "c_diatonic"), got ${JSON.stringify(s)}` };
        } else {
            patch.scaleData = s;
        }
    }
    if ('chordData' in raw) {
        const c = raw.chordData;
        if (c === null) {
            patch.chordData = null;
        } else if (typeof c !== 'string' || c.length === 0 || c.length > 64) {
            return { error: `chordData must be null or a chord token string (e.g. "c_7-17"), got ${JSON.stringify(c)}` };
        } else {
            patch.chordData = c;
        }
    }
    if ('chordInfo' in raw && raw.chordInfo !== null) {
        const info = raw.chordInfo;
        if (typeof info !== 'object' || Array.isArray(info)) {
            return { error: 'chordInfo must be null or an object {id, root, voicing}' };
        }
        const infoUnknown = Object.keys(info).filter(k => ['id', 'root', 'voicing'].indexOf(k) === -1);
        if (infoUnknown.length > 0) {
            return { error: `unknown chordInfo field(s): ${infoUnknown.join(', ')} (accepted: id, root, voicing)` };
        }
        if (typeof patch.chordData !== 'string') {
            return { error: 'chordInfo requires a non-null chordData in the same patch' };
        }
        if (info.id !== patch.chordData) {
            return { error: `chordInfo.id must equal chordData (got ${JSON.stringify(info.id)} vs ${JSON.stringify(patch.chordData)})` };
        }
        if (!Array.isArray(info.voicing) || info.voicing.length === 0 || info.voicing.length > 24 ||
            !info.voicing.every(n => Number.isInteger(n) && n >= 0 && n <= 127)) {
            return { error: 'chordInfo.voicing must be a non-empty array (max 24) of MIDI notes 0-127' };
        }
        if (info.root !== undefined && info.root !== null &&
            (!Number.isInteger(info.root) || info.root < 0 || info.root > 11)) {
            return { error: 'chordInfo.root must be an integer 0-11 (or omitted)' };
        }
        patch.chordInfo = {
            id: info.id,
            root: Number.isInteger(info.root) ? info.root : null,
            voicing: info.voicing.slice()
        };
    }
    if ('externalBassPc' in raw) {
        const b = raw.externalBassPc;
        if (b !== null && (!Number.isInteger(b) || b < 0 || b > 11)) {
            return { error: 'externalBassPc must be null or an integer 0-11' };
        }
        if (b !== null) {
            if (typeof patch.chordData !== 'string') {
                return { error: 'externalBassPc requires a non-null chordData in the same patch (bass is chord-scoped)' };
            }
            patch.externalBassPc = b;   // slash bass: the Root palette plays this pc
        }
        // null = no bass, same as omitting the field (bass is chord-scoped)
    }
    return { patch };
}

// Firestore polling stops WITHOUT the full stopPolling() reset: harmony
// state, held notes, and dedup survive so the local source takes over
// seamlessly (held notes keep sounding, identical state is not re-applied).
function pauseFirestoreForLocal() {
    connectionGeneration++;   // in-flight poll results become stale and are discarded
    config.enabled = false;
    if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
    }
    clearHoldTimers();        // pending Firestore downbeat holds must not land later
    maxApi.post('Firestore polling paused — local source took over (send a room code or "connect" to resume)');
}

/**
 * Firestore-style doc synthesized from a validated local chordInfo, so the
 * local source reuses the exact chordInfoMatches/resolveChordNotes path
 * (including the id === chordData stale protection) instead of growing a
 * parallel resolution code path.
 */
function docFromLocalChordInfo(info) {
    const fields = {
        id: { stringValue: info.id },
        voicing: { arrayValue: { values: info.voicing.map(n => ({ integerValue: String(n) })) } }
    };
    if (info.root !== null) fields.root = { integerValue: String(info.root) };
    return { fields: { chordInfo: { mapValue: { fields } } } };
}

function applyLocalUpdate(patch) {
    if (activeSource === 'firestore') pauseFirestoreForLocal();
    if (activeSource !== 'local') {
        activeSource = 'local';
        setStatus('local');
        maxApi.post(localPort > 0
            ? `Local harmony source active on http://127.0.0.1:${localPort}/harmony`
            : 'Local harmony source active (following the leader Bridge instance)');
    }
    const doc = patch.chordInfo ? docFromLocalChordInfo(patch.chordInfo) : {};
    applyHarmonyState(patch, doc, 0);   // real-time: no downbeat hold
}

function handleLocalRequest(req, res) {
    const cors = corsHeaders(req);
    const respond = (status, obj) => {
        res.writeHead(status, Object.assign({ 'Content-Type': 'application/json' }, cors));
        res.end(JSON.stringify(obj));
    };

    if (req.method === 'OPTIONS') {
        // Browser preflight for the application/json POST. Allowed methods /
        // headers are only meaningful with a reflected local origin.
        res.writeHead(204, Object.assign({
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
            'Access-Control-Max-Age': '86400'
        }, cors));
        res.end();
        return;
    }
    if (req.url !== '/harmony') {
        respond(404, { ok: false, error: 'not found; POST /harmony' });
        return;
    }
    if (req.method !== 'POST') {
        respond(405, { ok: false, error: 'method not allowed; POST /harmony' });
        return;
    }
    const ctype = String(req.headers['content-type'] || '').toLowerCase();
    if (ctype.indexOf('application/json') !== 0) {
        respond(415, { ok: false, error: 'Content-Type must be application/json' });
        return;
    }

    let body = '';
    let tooLarge = false;
    req.on('data', (chunk) => {
        if (tooLarge) return;
        body += chunk;
        if (body.length > LOCAL_BODY_LIMIT) {
            tooLarge = true;
            respond(413, { ok: false, error: `body exceeds ${LOCAL_BODY_LIMIT} bytes` });
            req.destroy();
        }
    });
    req.on('end', () => {
        if (tooLarge) return;
        let parsed;
        try {
            parsed = JSON.parse(body);
        } catch (e) {
            respond(400, { ok: false, error: 'invalid JSON' });
            return;
        }
        const v = validateLocalPatch(parsed);
        if (v.error) {
            maxApi.post(`Local update rejected: ${v.error}`);
            respond(400, { ok: false, error: v.error });
            return;
        }
        // Don't apply here: broadcast through the patch so EVERY Bridge
        // instance (this one included, via its own receive) applies it in
        // the 'localpatch' handler. Base64 so JSON quotes/commas survive
        // the Max symbol path.
        maxApi.outlet('localpatch', Buffer.from(JSON.stringify(v.patch)).toString('base64'));
        respond(200, { ok: true, source: 'local' });
    });
    req.on('error', () => { /* sender went away mid-request; nothing to apply */ });
}

function startLocalServer(port, isRetry) {
    stopLocalServer();
    if (!isRetry) localFollowerAnnounced = false;   // fresh episode on explicit (re)start
    if (!(port > 0)) {
        maxApi.post('Local harmony source disabled (port 0)');
        return;
    }
    const server = http.createServer(handleLocalRequest);
    server.on('error', (err) => {
        if (localServer === server) localServer = null;
        localPort = 0;
        if (err.code === 'EADDRINUSE') {
            // Another instance is the leader. Follow its lalork-localpatch
            // broadcasts and quietly retry the bind so this instance can
            // take over if the leader device goes away.
            if (!localFollowerAnnounced) {
                localFollowerAnnounced = true;
                maxApi.post(`Local harmony port ${port} held by another Bridge instance — ` +
                    'following its broadcasts; will take over if it goes away.');
            }
            localRetryTimer = setTimeout(() => {
                localRetryTimer = null;
                startLocalServer(port, true);
            }, LOCAL_RETRY_MS);
            if (localRetryTimer.unref) localRetryTimer.unref();
        } else {
            maxApi.post(`Local harmony source error: ${err.message}`);
        }
    });
    server.listen(port, '127.0.0.1', () => {
        localPort = port;
        if (localFollowerAnnounced) {
            localFollowerAnnounced = false;
            maxApi.post(`Local harmony leader gone — this instance took over http://127.0.0.1:${port}/harmony`);
        } else {
            maxApi.post(`Local harmony source listening on http://127.0.0.1:${port}/harmony`);
        }
    });
    server.unref();   // never keeps the node process alive on its own
    localServer = server;
}

function stopLocalServer() {
    if (localRetryTimer) {
        clearTimeout(localRetryTimer);
        localRetryTimer = null;
    }
    if (localServer) {
        try { localServer.close(); } catch (e) { /* already closed */ }
        localServer = null;
        localPort = 0;
    }
}

// ---------------------------------------------------------------------------
// Max Message Handlers
// ---------------------------------------------------------------------------

maxApi.addHandler('room', (...parts) => {
    // Room names can contain spaces ("Dylan's Band") and arrive as multiple args
    const code = parts.filter(p => p !== undefined && p !== null)
        .map(p => String(p)).join(' ').trim();
    if (!code) {
        config.roomCode = null;
        config.displayName = null;
        config.resolvedDocId = null;
        stopPolling();
        emitRoomcode('');  // empty roomcode signals "no room"
        setStatus('idle');
        maxApi.post('Room code cleared');
        return;
    }
    config.roomCode = code;
    config.displayName = null;    // typed/broadcast code is its own display
    config.resolvedDocId = null;  // Clear cached doc ID for re-resolution
    maxApi.post(`Room code set to "${code}"`);
    startPolling();  // Auto-connect whenever a room is set
});

// Lobby: fetch all ensembles and populate the device's dropdown
maxApi.addHandler('refreshRooms', async () => {
    try {
        const list = await fetchRoomList();
        maxApi.outlet('rooms', 'clear');
        for (const r of list) {
            maxApi.outlet('rooms', 'append', r.name);
        }
        maxApi.post(`Lobby: ${list.length} ensembles`);
    } catch (err) {
        maxApi.post(`Lobby refresh failed: ${err.message}`);
    }
});

// Lobby: connect to the Nth room in the last-fetched list (dropdown index)
maxApi.addHandler('selectRoom', (index) => {
    const i = parseInt(index, 10);
    if (isNaN(i) || i < 0 || i >= roomList.length) return;
    const r = roomList[i];
    config.roomCode = r.id;
    config.displayName = r.name;  // keep the friendly name in the room field
    config.resolvedDocId = r.id;  // already resolved, skip lookup
    emitRoomcode(r.name);         // patch mirrors into the room field
    maxApi.post(`Room selected from lobby: "${r.name}" (${r.id})`);
    startPolling();
});

maxApi.addHandler('project', (projectId) => {
    config.projectId = projectId;
    maxApi.post(`Project ID set to "${projectId}"`);
});

maxApi.addHandler('interval', (ms) => {
    config.pollInterval = Math.max(500, parseInt(ms, 10));  // Min 500ms
    maxApi.post(`Poll interval set to ${config.pollInterval}ms`);
    if (config.enabled) {
        startPolling();  // Restart with new interval
    }
});

maxApi.addHandler('connect', () => {
    if (!config.roomCode) {
        maxApi.post('Cannot connect: no room code set');
        setStatus('error');
        return;
    }
    startPolling();
});

maxApi.addHandler('disconnect', () => {
    stopPolling();
    emitRoomcode('');  // empty roomcode signals "no room"
    setStatus('disconnected');
    maxApi.post('Disconnected');
});

// Incoming MIDI note from the track (midiparse -> pack pitch vel ch).
// Velocity 0 note-on is treated as note-off. Channel defaults to 1.
maxApi.addHandler('noteIn', (pitch, velocity, channel) => {
    const p = parseInt(pitch, 10);
    const v = parseInt(velocity, 10);
    const ch = (channel === undefined) ? 1 : parseInt(channel, 10) || 1;
    if (isNaN(p) || isNaN(v) || p < 0 || p > 127) return;
    if (v > 0) noteOn(p, v, ch);
    else noteOff(p, ch);
});

// Incoming CC from the track (value, controller number - Max ctl order).
// CC123 (All Notes Off) clears bookkeeping and flushes generated notes.
maxApi.addHandler('ccIn', (value, controller) => {
    if (parseInt(controller, 10) === 123) flushAllNotes();
});

// Panic / cleanup from the patch (e.g. on device delete or transport stop)
maxApi.addHandler('flush', () => {
    flushAllNotes();
});

// NoteSource (from device dropdown): 0 = Chord, 1 = Root, 2 = Scale.
// Message name stays 'mode' to match the existing patch wiring.
maxApi.addHandler('mode', (m) => {
    const mode = parseInt(m, 10);
    if (isNaN(mode) || mode < 0 || mode >= NOTE_SOURCES.length || mode === noteSource) return;
    noteSource = mode;
    maxApi.post(`NoteSource: ${NOTE_SOURCES[mode]}`);
    remapActiveNotes();  // re-pitch held notes against the new palette
});

// Manual poll (for testing)
maxApi.addHandler('poll', () => {
    poll();
});

// Local harmony broadcast (leader's outlet → send lalork-localpatch →
// every instance's receive → prepend localpatch → here). ALL instances,
// the leader included, apply local updates through this handler, so they
// stay in lockstep via one code path. Payload: base64-encoded JSON patch.
// Re-validated on receipt — the wire is Max messages, not trusted state.
maxApi.addHandler('localpatch', (b64) => {
    let parsed;
    try {
        parsed = JSON.parse(Buffer.from(String(b64), 'base64').toString('utf8'));
    } catch (e) {
        maxApi.post(`localpatch: undecodable payload (${e.message})`);
        return;
    }
    const v = validateLocalPatch(parsed);
    if (v.error) {
        maxApi.post(`localpatch rejected: ${v.error}`);
        return;
    }
    applyLocalUpdate(v.patch);
});

// Local harmony source port (loopback HTTP endpoint). 0 disables.
maxApi.addHandler('localPort', (p) => {
    const port = parseInt(p, 10);
    if (isNaN(port) || port < 0 || port > 65535) {
        maxApi.post(`Invalid localPort: ${p}`);
        return;
    }
    startLocalServer(port);
});

// Report current config
maxApi.addHandler('info', () => {
    maxApi.post(`Config: room=${config.roomCode}, project=${config.projectId}, interval=${config.pollInterval}ms, ` +
        `enabled=${config.enabled}, source=${activeSource}, localPort=${localPort || 'off'}`);
});

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

// For the tests only (Max's node.script ignores a script's exports).
module.exports = { twelveKeyProjection, knownScaleForMask, parsedScaleForKeyMask, parseScaleData };

maxApi.post('Firestore Bridge loaded');

// No room is set at load time. The patch supplies one:
// - LALORK build: loadbang -> "room la-laptop-orchestra"
// - Ensemble Bridge: pattr-persisted textedit -> "room <code>"
// Receiving a room code auto-connects (see 'room' handler above).
setStatus('idle');

// The local harmony source listens immediately (loopback only), so the
// offline chain works with zero configuration: adapter POSTs → this device.
// With multiple instances this doubles as leader election: the first to
// bind wins; the rest follow the broadcast and retry (see startLocalServer).
startLocalServer(LOCAL_PORT_DEFAULT);

// Tell the patch the script is running and handlers are registered, so it can
// safely deliver the room code (loadbang messages can arrive before the
// script starts; this closes that race).
maxApi.outlet('loaded', 1);
