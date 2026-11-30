#!/usr/bin/env node
/**
 * Deterministic tests for the stand-in scale (#35): a custom or microtonal
 * room scale reaches Live's 12-tone Scale Awareness as the standard scale
 * formed by the 12 keys that carry it (the Scale Navigator "12-key rule").
 *
 *   - the rule itself, pinned by the vectors shared with the other
 *     implementations of the rule (do not edit one side only)
 *   - room path: scaleInfo with decimal pitch classes -> rootNote/scaleName
 *   - a scale whose keys form none of the 57 scales leaves Live unchanged,
 *     logged once
 *   - standard scales are untouched (with or without scaleInfo)
 *
 * No network, no Max: max-api and https are mocked.
 *
 * Usage: node test/stand-in-scale-test.js
 */

const assert = require('assert');
const Module = require('module');

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const handlers = {};
const outlets = [];
const posts = [];

const mockMaxApi = {
    addHandler(name, fn) { handlers[name] = fn; },
    outlet(...args) { outlets.push(args); },
    post(msg) { posts.push(String(msg)); }
};

// Current Firestore room doc served to every GET
let mockDoc = null;

const mockHttps = {
    Agent: function () {},
    get(url, opts, cb) {
        if (typeof opts === 'function') cb = opts;
        process.nextTick(() => {
            const listeners = {};
            const res = { statusCode: 200, on(ev, fn) { listeners[ev] = fn; return res; } };
            cb(res);
            process.nextTick(() => {
                listeners['data'](JSON.stringify(mockDoc));
                listeners['end']();
            });
        });
        return { on() { return this; } };
    },
    request() { throw new Error('httpPost not expected in these tests'); }
};

const origLoad = Module._load;
Module._load = function (request) {
    if (request === 'max-api') return mockMaxApi;
    if (request === 'https') return mockHttps;
    return origLoad.apply(this, arguments);
};

// ---------------------------------------------------------------------------
// The shared 12-key vectors
//
// keysInUse: the 12 keys carrying the scale. bent: [key, offset in semitones]
// for the retuned keys only. standIn: [root, classIndex] (0 acoustic,
// 1 diatonic, 2 harmonic major, 3 harmonic minor, 4 octatonic, 5 hexatonic,
// 6 whole tone), or null.
// ---------------------------------------------------------------------------

const VECTORS = [
    { name: 'quarter-tone scale A: Eb diatonic, D and G half-flat', pitchClasses: [0, 1.5, 3, 5, 6.5, 8, 10], keysInUse: [0, 2, 3, 5, 7, 8, 10], bent: [[2, -0.5], [7, -0.5]], standIn: [3, 1] },
    { name: 'quarter-tone scale B: Ab diatonic, G half-flat', pitchClasses: [0, 1, 3, 5, 6.5, 8, 10], keysInUse: [0, 1, 3, 5, 7, 8, 10], bent: [[7, -0.5]], standIn: [8, 1] },
    { name: 'quarter-tone scale C: Db diatonic, Ab half-flat', pitchClasses: [0, 1, 3, 5, 6, 7.5, 10], keysInUse: [0, 1, 3, 5, 6, 8, 10], bent: [[8, -0.5]], standIn: [1, 1] },
    { name: 'quarter-tone scale D: Ab diatonic, G half-sharp', pitchClasses: [0, 1, 3, 5, 7.5, 8, 10], keysInUse: [0, 1, 3, 5, 7, 8, 10], bent: [[7, 0.5]], standIn: [8, 1] },
    { name: 'quarter-tone scale E: F diatonic, D and A half-flat', pitchClasses: [0, 1.5, 4, 5, 7, 8.5, 10], keysInUse: [0, 2, 4, 5, 7, 9, 10], bent: [[2, -0.5], [9, -0.5]], standIn: [5, 1] },
    { name: 'quarter-tone scale F: Eb diatonic, G half-flat', pitchClasses: [0, 2, 3, 5, 6.5, 8, 10], keysInUse: [0, 2, 3, 5, 7, 8, 10], bent: [[7, -0.5]], standIn: [3, 1] },
    { name: 'quarter-tone scale G: Eb diatonic, G half-sharp', pitchClasses: [0, 2, 3, 5, 7.5, 8, 10], keysInUse: [0, 2, 3, 5, 7, 8, 10], bent: [[7, 0.5]], standIn: [3, 1] },
    { name: 'quarter-tone scale H: Db diatonic, F half-sharp', pitchClasses: [0, 1, 3, 5.5, 6, 8, 10], keysInUse: [0, 1, 3, 5, 6, 8, 10], bent: [[5, 0.5]], standIn: [1, 1] },
    { name: 'quarter-tone scale I: Ab diatonic, Bb half-sharp', pitchClasses: [0, 1, 3, 5, 7, 8, 10.5], keysInUse: [0, 1, 3, 5, 7, 8, 10], bent: [[10, 0.5]], standIn: [8, 1] },
    { name: 'quarter-tone scale J: E diatonic, B half-flat', pitchClasses: [1, 3, 4, 6, 8, 9, 10.5], keysInUse: [1, 3, 4, 6, 8, 9, 11], bent: [[11, -0.5]], standIn: [4, 1] },
    { name: 'F diatonic (plain)', pitchClasses: [0, 2, 4, 5, 7, 9, 10], keysInUse: [0, 2, 4, 5, 7, 9, 10], bent: [], standIn: [5, 1] },
    { name: 'D acoustic (plain)', pitchClasses: [0, 2, 4, 6, 8, 9, 11], keysInUse: [0, 2, 4, 6, 8, 9, 11], bent: [], standIn: [2, 0] }
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function out(name) { return outlets.filter(o => o[0] === name).map(o => o[1]); }
function clearOut() { outlets.length = 0; posts.length = 0; }

const num = (n) => Number.isInteger(n) ? { integerValue: String(n) } : { doubleValue: n };

// Room doc as a v2 host writes it: the legacy id strings plus scaleInfo
function roomDoc({ scaleData, scaleInfo }) {
    const fields = {
        bpm: { integerValue: '120' },
        scaleData: { stringValue: scaleData }
    };
    if (scaleInfo) {
        fields.scaleInfo = { mapValue: { fields: {
            id: { stringValue: scaleInfo.id },
            name: { stringValue: scaleInfo.name },
            root: num(scaleInfo.root),
            pitchClasses: { arrayValue: { values: scaleInfo.pitchClasses.map(num) } },
            scaleClass: { stringValue: scaleInfo.scaleClass },
            isCustom: { booleanValue: scaleInfo.isCustom }
        } } };
    }
    return { fields };
}

function customRoom(id, pitchClasses, name) {
    return roomDoc({
        scaleData: id,
        scaleInfo: { id, name: name || 'quarter-tone scale', root: 5, pitchClasses, scaleClass: 'custom', isCustom: true }
    });
}

let passed = 0;
function ok(name, fn) { fn(); passed++; console.log(`  ok - ${name}`); }

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

async function main() {
    mockDoc = roomDoc({ scaleData: 'c_diatonic' });
    const bridge = require('../code/firestore-bridge.js');
    handlers.localPort(0);       // these tests never use the local source
    handlers.interval(600000);   // effectively single-shot; polls driven manually

    // --- The rule, pinned by the shared vectors ---

    for (const v of VECTORS) {
        ok(`vector: ${v.name}`, () => {
            const p = bridge.twelveKeyProjection(v.pitchClasses);
            assert.deepStrictEqual(p.keys.map(k => k.key), v.keysInUse);
            assert.deepStrictEqual(p.keys.filter(k => k.offset !== 0).map(k => [k.key, k.offset]), v.bent);
            assert.deepStrictEqual(p.standIn ? [p.standIn.root, p.standIn.classIndex] : null, v.standIn);
            assert.deepStrictEqual(p.leftOut, []);
        });
    }

    ok('rule: keys that form none of the 57 scales have no stand-in', () => {
        // C major pentatonic with a neutral third: keys C D E G A
        const p = bridge.twelveKeyProjection([0, 2, 3.5, 7, 9]);
        assert.deepStrictEqual(p.keys.map(k => k.key), [0, 2, 4, 7, 9]);
        assert.deepStrictEqual(p.keys.filter(k => k.offset !== 0).map(k => [k.key, k.offset]), [[4, -0.5]]);
        assert.strictEqual(p.standIn, null);
    });

    ok('every one of the 57 scales maps back to what its room token sets in Live', () => {
        const roots = ['c', 'cs', 'd', 'eb', 'e', 'f', 'fs', 'g', 'ab', 'a', 'bb', 'b'];
        const tokens = [];
        for (const cls of ['diatonic', 'acoustic', 'harmonic_minor', 'harmonic_major']) {
            for (const r of roots) tokens.push(`${r}_${cls}`);
        }
        tokens.push('whole_tone_1', 'whole_tone_2', 'octatonic_1', 'octatonic_2', 'octatonic_3',
            'hexatonic_1', 'hexatonic_2', 'hexatonic_3', 'hexatonic_4');
        assert.strictEqual(tokens.length, 57);
        const intervals = {
            diatonic: [0, 2, 4, 5, 7, 9, 11], acoustic: [0, 2, 4, 6, 7, 9, 10],
            harmonic_minor: [0, 2, 3, 5, 7, 8, 11], harmonic_major: [0, 2, 4, 5, 7, 8, 11],
            whole_tone: [0, 2, 4, 6, 8, 10], octatonic: [0, 1, 3, 4, 6, 7, 9, 10],
            hexatonic: [0, 3, 4, 7, 8, 11]
        };
        const masks = new Set();
        for (const token of tokens) {
            const parsed = bridge.parseScaleData(token);
            assert.ok(parsed && parsed.abletonScaleName, token);
            const pcs = intervals[parsed.scaleClass].map(iv => (parsed.root + iv) % 12);
            const mask = pcs.reduce((m, pc) => m | (1 << pc), 0);
            masks.add(mask);
            // the bridge's own lookup: same root, class and Live scale name as the token
            assert.deepStrictEqual(bridge.parsedScaleForKeyMask(mask), parsed, token);
            // and the rule recognises the same keys as the same class
            const p = bridge.twelveKeyProjection(pcs);
            assert.strictEqual(p.keyMask, mask, token);
            assert.strictEqual(p.standIn && p.standIn.scaleClass, parsed.scaleClass, token);
        }
        assert.strictEqual(masks.size, 57);
    });

    // --- Room path ---

    handlers.room('test-room');
    clearOut();   // drop the display resets every (re)connect emits
    await sleep(50);
    ok('regression: standard room scale (no scaleInfo) sets Live as before', () => {
        assert.deepStrictEqual(out('rootNote'), [0]);
        assert.deepStrictEqual(out('scaleName'), ['Major']);
        assert.deepStrictEqual(out('rootName'), ['C']);
        assert.deepStrictEqual(out('scaleClass'), ['Diatonic']);
        assert.ok(posts.includes('Scale: C Diatonic → Ableton Major'));
    });

    clearOut();
    mockDoc = roomDoc({
        scaleData: 'g_harmonic_minor',
        scaleInfo: { id: 'g_harmonic_minor', name: 'harmonic minor', root: 7, pitchClasses: [7, 9, 10, 0, 2, 3, 6], scaleClass: 'harmonic_minor', isCustom: false }
    });
    handlers.poll(); await sleep(50);
    ok('regression: standard room scale with a 12-TET scaleInfo keeps the plain path', () => {
        assert.deepStrictEqual(out('rootNote'), [7]);
        assert.deepStrictEqual(out('scaleName'), ['Harmonic Minor']);
        assert.deepStrictEqual(out('rootName'), ['G']);
        assert.deepStrictEqual(out('scaleClass'), ['Harmonic Minor']);
        assert.ok(posts.includes('Scale: G Harmonic Minor → Ableton Harmonic Minor'));
        assert.ok(!posts.some(p => p.includes('stand-in')));
    });

    clearOut();
    mockDoc = customRoom('custom_1_aaaaaa', [0, 1.5, 3, 5, 6.5, 8, 10]);
    handlers.poll(); await sleep(50);
    ok('quarter-tone scale [0, 1.5, 3, 5, 6.5, 8, 10] sets its stand-in: Eb diatonic', () => {
        assert.deepStrictEqual(out('rootNote'), [3]);
        assert.deepStrictEqual(out('scaleName'), ['Major']);
        assert.deepStrictEqual(out('rootName'), ['D#']);
        assert.deepStrictEqual(out('scaleClass'), ['Diatonic']);
        assert.ok(posts.includes(
            'Scale: "quarter-tone scale" → stand-in D# Diatonic → Ableton Major; bent keys: D -50c, G -50c'),
            JSON.stringify(posts));
        assert.ok(!posts.some(p => p.includes('Unknown')));
    });

    ok('the Scale palette plays the stand-in keys', () => {
        handlers.mode(2);
        outlets.length = 0;
        const whiteKeys = [60, 62, 64, 65, 67, 69, 71];
        whiteKeys.forEach(p => handlers.noteIn(p, 100, 1));
        const played = outlets.filter(o => o[0] === 'midiNote' && o[2] > 0).map(o => o[1]);
        whiteKeys.forEach(p => handlers.noteIn(p, 0, 1));
        handlers.mode(0);
        assert.deepStrictEqual(played, [60, 62, 63, 65, 67, 68, 70]);
    });

    clearOut();
    handlers.poll(); await sleep(50);
    handlers.poll(); await sleep(50);
    ok('an unchanged custom scale is not re-applied on later polls', () => {
        assert.deepStrictEqual(out('rootNote'), []);
        assert.deepStrictEqual(out('scaleName'), []);
        assert.deepStrictEqual(posts, []);
    });

    clearOut();
    mockDoc = customRoom('custom_1_aaaaaa', [0, 1, 3, 5, 6.5, 8, 10]);
    handlers.poll(); await sleep(50);
    ok('same id, edited pitches [0, 1, 3, 5, 6.5, 8, 10] re-applies: Ab diatonic', () => {
        assert.deepStrictEqual(out('rootNote'), [8]);
        assert.deepStrictEqual(out('scaleName'), ['Major']);
        assert.deepStrictEqual(out('rootName'), ['G#']);
        assert.ok(posts.includes(
            'Scale: "quarter-tone scale" → stand-in G# Diatonic → Ableton Major; bent keys: G -50c'),
            JSON.stringify(posts));
    });

    clearOut();
    mockDoc = customRoom('custom_2_bbbbbb', [0, 2, 3.5, 7, 9], 'neutral pentatonic');
    handlers.poll(); await sleep(50);
    handlers.poll(); await sleep(50);
    handlers.poll(); await sleep(50);
    ok('no stand-in: Live is left on the previous scale, logged once', () => {
        assert.deepStrictEqual(out('rootNote'), []);
        assert.deepStrictEqual(out('scaleName'), []);
        assert.deepStrictEqual(out('rootName'), []);
        assert.deepStrictEqual(out('scaleClass'), []);
        assert.deepStrictEqual(posts, [
            'Scale: "neutral pentatonic" [0 2 3.5 7 9] has no stand-in (its keys C D E G A ' +
            "form none of the 57 scales) — Live's scale left unchanged"
        ]);
    });

    clearOut();
    mockDoc = customRoom('custom_3_cccccc', [2, 4, 6, 8, 9, 11, 0], 'custom 12-tone');
    handlers.poll(); await sleep(50);
    ok('a custom 12-TET scale that is one of the 57 sets that scale, no bent keys', () => {
        assert.deepStrictEqual(out('rootNote'), [2]);
        assert.deepStrictEqual(out('scaleName'), ['Lydian Dominant']);
        assert.deepStrictEqual(out('scaleClass'), ['Acoustic']);
        assert.ok(posts.includes('Scale: "custom 12-tone" → stand-in D Acoustic → Ableton Lydian Dominant'),
            JSON.stringify(posts));
    });

    clearOut();
    mockDoc = customRoom('custom_4_dddddd', [0, 3, 4, 7.5, 8, 11], 'bent hexatonic');
    handlers.poll(); await sleep(50);
    ok('a symmetric stand-in uses the room vocabulary root (hexatonic_4 -> E, Messiaen 3)', () => {
        assert.deepStrictEqual(out('rootNote'), [4]);
        assert.deepStrictEqual(out('scaleName'), ['Messiaen 3']);
        assert.deepStrictEqual(out('scaleClass'), ['Hexatonic']);
    });

    clearOut();
    mockDoc = roomDoc({
        scaleData: 'custom_5_eeeeee',
        scaleInfo: { id: 'custom_1_aaaaaa', name: 'stale', root: 5, pitchClasses: [0, 1.5, 3, 5, 6.5, 8, 10], scaleClass: 'custom', isCustom: true }
    });
    handlers.poll(); await sleep(50);
    ok('a stale scaleInfo (id != scaleData) is ignored: behaviour as before', () => {
        assert.deepStrictEqual(out('rootNote'), []);
        assert.deepStrictEqual(out('scaleName'), []);
        assert.deepStrictEqual(posts, ['Unknown root: "custom"']);
    });

    clearOut();
    mockDoc = roomDoc({ scaleData: 'c_diatonic' });
    handlers.poll(); await sleep(50);
    ok('back to a standard scale after a custom one', () => {
        assert.deepStrictEqual(out('rootNote'), [0]);
        assert.deepStrictEqual(out('scaleName'), ['Major']);
    });

    handlers.disconnect();
    console.log(`\n${passed} checks passed`);
}

main().catch(err => { console.error(err); process.exit(1); });
