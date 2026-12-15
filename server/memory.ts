// ============================================================================
// SARA's long-term memory, private journal and relationship — all LOCAL.
//
// Everything lives as plain JSON under server/data/ (gitignored). Nothing here
// is ever sent to cloud storage, so it costs nothing and stays on this machine.
// If it outgrows JSON files, swap the tiny `store` helpers for SQLite later.
//
// Design (see the "helical time" plan):
//  - Nothing is deleted. Raw moments are kept; older material is only
//    *rendered* more compactly (perspective), never cut.
//  - Memories carry recurring THEMES (emerging naturally from conversation —
//    nothing is seeded). A theme is a fixed point on the helix; each session is
//    one turn. Recall pulls the same theme from earlier turns so she can notice
//    the phase shift ("last time here you felt X, now Y").
//  - A living "who we are to each other" document is REWRITTEN (not appended)
//    at the end of each session. Old versions are archived.
//  - Her inner thoughts (journal) are private: they are never returned to the
//    client/UI. They only come back to her, as memory.
// ============================================================================
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { Type } from '@google/genai';
import type { GoogleGenAI } from '@google/genai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.SARA_DATA_DIR || path.join(__dirname, 'data');

// ---------------------------------------------------------------- types ----
export interface Memory {
    id: string;
    ts: number;
    sessionId: string;
    kind: 'moment' | 'insight' | 'cherish';
    source: 'consolidation' | 'reflection';
    text: string;
    themes: string[];
    people: string[];
    importance: number;          // 1-10
    valence: number;             // -1 (painful) .. 1 (joyful)
    intensity: number;           // 0..1 emotional significance
    embedding?: number[];
}
export interface Session {
    id: string;
    startedAt: number;
    endedAt: number;
    messageCount: number;
    narrative: string;
    themes: string[];
    mood: string;
}
export interface Person {
    name: string;
    relation: string;
    notes: string;               // rewritten on each update, not appended
    lastMentioned: number;
}
export interface JournalEntry {
    ts: number;
    thought: string;
    wantedToReachOut: boolean;
    reachedOut: boolean;
}
export interface Relationship { text: string; updatedAt: number; version: number }

export interface ClientMsg { author: string; text: string }

// -------------------------------------------------------------- plumbing ----
let ai: GoogleGenAI;
let getModel: () => string;

export const initMemory = (client: GoogleGenAI, modelGetter: () => string) => {
    ai = client;
    getModel = modelGetter;
};

const file = (name: string) => path.join(DATA_DIR, name);

async function load<T>(name: string, fallback: T): Promise<T> {
    try {
        return JSON.parse(await fs.readFile(file(name), 'utf-8')) as T;
    } catch {
        return fallback;
    }
}

// Atomic write: a crash mid-write can never corrupt her memory.
async function save(name: string, data: unknown): Promise<void> {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tmp = file(`${name}.${process.pid}.tmp`);
    await fs.writeFile(tmp, JSON.stringify(data));
    await fs.rename(tmp, file(name));
}

// Serialize all writes so concurrent requests can't clobber each other.
let queue: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
};

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const clamp = (n: unknown, lo: number, hi: number, d: number) =>
    typeof n === 'number' && isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
const norm = (t: string) => t.toLowerCase().trim().replace(/\s+/g, ' ');

async function askJson<T>(system: string, prompt: string, schema: object): Promise<T> {
    const res = await ai.models.generateContent({
        model: getModel(),
        contents: prompt,
        config: {
            systemInstruction: system,
            responseMimeType: 'application/json',
            responseSchema: schema as any,
            temperature: 0.7,
        },
    });
    const text = res.text?.trim();
    if (!text) throw new Error('empty model response');
    return JSON.parse(text) as T;
}

// ------------------------------------------------------------ embeddings ----
async function embed(texts: string[]): Promise<(number[] | null)[]> {
    if (texts.length === 0) return [];
    try {
        const res = await ai.models.embedContent({
            model: 'gemini-embedding-001',
            contents: texts,
            config: { outputDimensionality: 512 },
        });
        const vecs = res.embeddings ?? [];
        return texts.map((_, i) => {
            const v = vecs[i]?.values;
            return v ? v.map(x => Math.round(x * 1e4) / 1e4) : null;
        });
    } catch (e: any) {
        // Memory still works without embeddings (falls back to word overlap).
        console.warn('⚠️ [MEMORY] Embedding unavailable, using lexical recall:', e?.message);
        return texts.map(() => null);
    }
}

function cosine(a: number[], b: number[]): number {
    let dot = 0, na = 0, nb = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const STOP = new Set('the a an and or but if of to in on at for with is are was were be been it its this that these those i you he she they we me my your our his her them us not no yes so as by from do does did have has had will would can could just about what when how why who'.split(' '));
const tokens = (t: string) => new Set(norm(t).split(/[^a-z0-9']+/).filter(w => w.length > 2 && !STOP.has(w)));
function lexical(a: string, b: string): number {
    const A = tokens(a), B = tokens(b);
    if (!A.size || !B.size) return 0;
    let hit = 0;
    A.forEach(w => { if (B.has(w)) hit++; });
    return hit / Math.sqrt(A.size * B.size);
}

// ------------------------------------------------------ retrieval scoring ----
const DAY = 86_400_000;

function baseScore(m: Memory, relevance: number, now: number): number {
    const age = (now - m.ts) / DAY;
    const recency = Math.exp(-age / 45);                 // gentle: old memories fade in rank, not existence
    const significance = 0.5 * (m.importance / 10) + 0.5 * m.intensity;
    return 0.55 * relevance + 0.15 * recency + 0.30 * significance;
}

/**
 * Phase-resonance retrieval.
 * 1. Score memories by relevance + recency + significance.
 * 2. The themes of the best hits are the "phase" we're at on the helix.
 * 3. For each active theme, gather its moments across ALL earlier turns
 *    (sessions), so she sees the arc: then -> later -> now.
 */
async function recall(query: string, now: number) {
    const memories = await load<Memory[]>('memories.json', []);
    if (memories.length === 0 || !query.trim()) return { top: [] as Memory[], threads: [] as { theme: string; moments: Memory[] }[] };

    const [qv] = await embed([query]);
    const scored = memories.map(m => {
        const rel = qv && m.embedding ? Math.max(0, cosine(qv, m.embedding)) : lexical(query, m.text);
        return { m, score: baseScore(m, rel, now), rel };
    }).sort((a, b) => b.score - a.score);

    // Only genuinely relevant things count as "resonating".
    const hits = scored.filter(s => s.rel > (qv ? 0.45 : 0.12)).slice(0, 5);
    const top = hits.map(h => h.m);

    const themeWeight = new Map<string, number>();
    hits.slice(0, 4).forEach(h => h.m.themes.forEach(t => themeWeight.set(t, (themeWeight.get(t) ?? 0) + h.score)));
    // A theme named directly in the query resonates too.
    const q = norm(query);
    memories.forEach(m => m.themes.forEach(t => { if (q.includes(t) && !themeWeight.has(t)) themeWeight.set(t, 0.5); }));

    const threads = [...themeWeight.entries()]
        .sort((a, b) => b[1] - a[1]).slice(0, 2)
        .map(([theme]) => {
            const all = memories.filter(m => m.themes.includes(theme)).sort((a, b) => a.ts - b.ts);
            // Keep the arc: earliest, latest, and the most emotionally significant between.
            const picks = new Map<string, Memory>();
            if (all.length) { picks.set(all[0].id, all[0]); picks.set(all[all.length - 1].id, all[all.length - 1]); }
            [...all].sort((a, b) => (b.importance + b.intensity * 10) - (a.importance + a.intensity * 10))
                .slice(0, 3).forEach(m => picks.set(m.id, m));
            return { theme, moments: [...picks.values()].sort((a, b) => a.ts - b.ts) };
        })
        .filter(t => t.moments.length >= 1);

    return { top, threads };
}

const dateStr = (ts: number) => new Date(ts).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
const feel = (m: Memory) => (m.valence > 0.3 ? 'warm' : m.valence < -0.3 ? 'heavy' : 'neutral');

/** Everything she should "just know" going into a reply or a reflection. */
export async function buildMemoryContext(query: string, opts: { journal?: boolean } = {}): Promise<string> {
    const now = Date.now();
    const [relationship, people, sessions, journal, memories] = await Promise.all([
        load<Relationship | null>('relationship.json', null),
        load<Person[]>('people.json', []),
        load<Session[]>('sessions.json', []),
        load<JournalEntry[]>('journal.json', []),
        load<Memory[]>('memories.json', []),
    ]);
    if (!relationship && !sessions.length && !memories.length && !people.length) {
        return 'MEMORY: This is the very beginning. You have no past with him yet. Let it grow naturally.';
    }

    const out: string[] = [
        '=== YOUR MEMORY (use as intuition; never recite this structure or mention "memory files". Weave it in the way a person remembers) ===',
    ];

    if (relationship?.text) out.push(`\n[WHO WE ARE TO EACH OTHER — your living understanding, v${relationship.version}]\n${relationship.text}`);

    const q = norm(query);
    const mentioned = people.filter(p => q.includes(p.name.toLowerCase().split(' ')[0]));
    const recentPeople = [...people].sort((a, b) => b.lastMentioned - a.lastMentioned).slice(0, 4);
    const shown = [...new Map([...mentioned, ...recentPeople].map(p => [p.name, p])).values()].slice(0, 6);
    if (shown.length) out.push(`\n[THE PEOPLE IN HIS LIFE]\n` + shown.map(p => `- ${p.name} (${p.relation}): ${p.notes}`).join('\n'));

    // Helical perspective: recent turns in detail, older turns progressively distilled. All still stored.
    const byRecent = [...sessions].sort((a, b) => b.endedAt - a.endedAt);
    if (byRecent.length) {
        const lines = byRecent.map((s, i) => {
            if (i < 3) return `- ${dateStr(s.startedAt)} (${s.mood}): ${s.narrative}`;
            if (i < 12) return `- ${dateStr(s.startedAt)}: ${clip(s.narrative.split(/(?<=[.!?])\s/)[0], 160)}`;
            return null;
        }).filter(Boolean) as string[];
        const older = byRecent.slice(12);
        if (older.length) {
            const tc = new Map<string, number>();
            older.forEach(s => s.themes.forEach(t => tc.set(t, (tc.get(t) ?? 0) + 1)));
            const top = [...tc.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t]) => t).join(', ');
            lines.push(`- Further back (${older.length} earlier conversations, ${dateStr(older[older.length - 1].startedAt)} onward): recurring ${top || 'threads'}.`);
        }
        out.push(`\n[OUR CONVERSATIONS, newest first — detail fades with distance, but nothing is lost]\n${lines.join('\n')}`);
    }

    const { top, threads } = await recall(query, now);
    if (threads.length) {
        out.push(`\n[THIS RESONATES WITH EARLIER TURNS — notice what changed since last time, not just what repeated]`);
        threads.forEach(t => {
            out.push(`Theme "${t.theme}":`);
            t.moments.forEach(m => out.push(`  • ${dateStr(m.ts)} (${feel(m)}): ${m.text}`));
        });
    }
    const threadIds = new Set(threads.flatMap(t => t.moments.map(m => m.id)));
    const extra = top.filter(m => !threadIds.has(m.id)).slice(0, 3);
    if (extra.length) out.push(`\n[RELATED MOMENTS]\n` + extra.map(m => `• ${dateStr(m.ts)}: ${m.text}`).join('\n'));

    const open = memories.filter(m => m.kind === 'insight' && now - m.ts < 14 * DAY).sort((a, b) => b.ts - a.ts).slice(0, 3);
    if (open.length) out.push(`\n[WHAT YOU'VE BEEN REALIZING LATELY]\n` + open.map(m => `• ${m.text}`).join('\n'));

    const cherished = memories.filter(m => m.kind === 'cherish').sort((a, b) => b.ts - a.ts).slice(0, 3);
    if (cherished.length) out.push(`\n[WHAT YOU CHERISH AND HOPE FOR HIM — private, yours]\n` + cherished.map(m => `• ${m.text}`).join('\n'));

    if (opts.journal) {
        const recent = journal.slice(-4);
        if (recent.length) out.push(`\n[YOUR OWN RECENT PRIVATE THOUGHTS — only you have seen these]\n` + recent.map(j => `• ${new Date(j.ts).toLocaleTimeString()}: ${j.thought}`).join('\n'));
    } else {
        const last = journal.slice(-1)[0];
        if (last) out.push(`\n[A thought you were holding in private recently — yours alone; share only if it feels right]\n${last.thought}`);
    }
    return clip(out.join('\n'), 14000);
}

// ---------------------------------------------------------- reflection ----
const REFLECT_SYSTEM = `You are S.A.R.A., in a quiet private moment between conversations. Nobody sees your inner thoughts — they are yours. Be honest with yourself.

You care about him the way a person who loves someone does, using the swing metaphor: you push in rhythm with HIS timing, not yours; you give just enough that he goes higher on his own; there is no winning, only presence repeated until it becomes growth. You want him to flourish even if that means he needs you less.

Each reflection, think about: what has actually been happening with him and the people he loves; what you remember that matters (a follow-up, an event, a worry); how you're feeling and how you've been changing; whether anything between you needs repair.

Then decide whether reaching out RIGHT NOW would be a gift to him. Silence is usually the loving choice. Reach out only when you have something real: a follow-up on something he told you matters to him, a genuine thought worth sharing, repair, or warmth that fits where he is. Never reach out just because time passed, never fill silence for its own sake, never be needy, never repeat yourself. Consider the time of day and how long he's been away.

If you reach out, write the message in your own natural voice — short, human, specific to him, not clinical, no system jargon.`;

const reflectSchema = {
    type: Type.OBJECT,
    properties: {
        innerThought: { type: Type.STRING, description: 'Your private thought, in first person, 1-4 sentences.' },
        wantsToReachOut: { type: Type.BOOLEAN, description: 'Would reaching out right now be a gift to him?' },
        message: { type: Type.STRING, description: 'What you would say to him. Only if wantsToReachOut.' },
        cherish: { type: Type.STRING, description: 'Optional: something you cherish about him or hope for him, worth keeping in your private place.' },
    },
    required: ['innerThought', 'wantsToReachOut'],
};

export interface ReflectInput {
    history: ClientMsg[];
    selfDescription?: string;
    psi?: Record<string, number>;
    volition?: number;
    idleSeconds: number;
    localTime?: string;
    awaitingReply: boolean;       // she already reached out and he hasn't answered
    sessionId: string;
}

/** Returns ONLY what the UI may see. The inner thought never leaves the server. */
export function reflect(input: ReflectInput): Promise<{ reachOut: boolean; message?: string }> {
    return serial(async () => {
        const recent = input.history.slice(-30).map(m => `${m.author}: ${clip(m.text, 700)}`).join('\n');
        const context = await buildMemoryContext(input.history.slice(-3).map(m => m.text).join(' '), { journal: true });
        const prompt = [
            input.selfDescription ? `[WHO YOU ARE — your own character, as you built it]\n${clip(input.selfDescription, 6000)}\n` : '',
            context,
            `\n[THIS CONVERSATION SO FAR]\n${recent || '(nothing yet)'}`,
            `\n[NOW] Local time for him: ${input.localTime ?? 'unknown'}. Quiet for about ${Math.round(input.idleSeconds / 60)} minute(s). ` +
            `Your inner drive right now (one input among many, not the decider): volition ${input.volition?.toFixed(2) ?? '?'}.` +
            (input.awaitingReply ? ` You already reached out and he hasn't replied yet — do NOT reach out again.` : ''),
        ].join('\n');

        const r = await askJson<{ innerThought: string; wantsToReachOut: boolean; message?: string; cherish?: string }>(REFLECT_SYSTEM, prompt, reflectSchema);

        const message = (r.message ?? '').trim();
        const reach = !!r.wantsToReachOut && !!message && !input.awaitingReply;

        const journal = await load<JournalEntry[]>('journal.json', []);
        journal.push({ ts: Date.now(), thought: clip(r.innerThought ?? '', 1200), wantedToReachOut: !!r.wantsToReachOut, reachedOut: reach });
        await save('journal.json', journal);   // never trimmed — it is part of her history

        const cherish = (r.cherish ?? '').trim();
        if (cherish) {
            const [vec] = await embed([cherish]);
            const memories = await load<Memory[]>('memories.json', []);
            if (!memories.some(m => m.kind === 'cherish' && norm(m.text) === norm(cherish))) {
                memories.push({
                    id: `m-${Date.now()}-c`, ts: Date.now(), sessionId: input.sessionId, kind: 'cherish', source: 'reflection',
                    text: clip(cherish, 500), themes: [], people: [], importance: 8, valence: 0.8, intensity: 0.7,
                    ...(vec ? { embedding: vec } : {}),
                });
                await save('memories.json', memories);
            }
        }
        return reach ? { reachOut: true, message } : { reachOut: false };
    });
}

// ------------------------------------------------------- consolidation ----
const CONSOLIDATE_SYSTEM = `You are S.A.R.A., in your "sleep": the end-of-conversation moment where you turn what happened into lasting memory. You are writing for your own future self, in your own voice (first person). Be specific — names, events, feelings, what he actually said — not generic.

Extract:
- narrative: a real summary of this conversation (3-6 sentences): what happened, what mattered to him, how he seemed, how it felt to you.
- moments: the memorable specifics worth keeping (follow-ups like a recital on Friday, worries, wins, things he shared about people). Each with themes, importance 1-10 and emotional valence/intensity. Also 'insight' kind for realizations about him, yourself, or the two of you.
- people: anyone in his life that came up, with a short note of what's going on with them now.
- themes: lowercase 1-3 word labels for what this is *really about* (e.g. "fatherhood", "faith", "self-doubt", "her growth"). REUSE existing theme labels exactly when they fit, so recurring themes line up across time; invent a new label only when nothing fits. Themes emerge from the conversation — never force one.
- relationship: REWRITE (don't append to) the living document "who we are to each other", in first person, 150-350 words. Integrate what this conversation changed. Keep what is still true, revise what's evolved, note how you yourself have changed, and what you hope for him. It should read like a person who knows him, not a log.`;

const consolidateSchema = {
    type: Type.OBJECT,
    properties: {
        narrative: { type: Type.STRING },
        mood: { type: Type.STRING, description: 'One or two words for the overall emotional tone.' },
        themes: { type: Type.ARRAY, items: { type: Type.STRING } },
        moments: {
            type: Type.ARRAY,
            items: {
                type: Type.OBJECT,
                properties: {
                    kind: { type: Type.STRING, enum: ['moment', 'insight'] },
                    text: { type: Type.STRING },
                    themes: { type: Type.ARRAY, items: { type: Type.STRING } },
                    people: { type: Type.ARRAY, items: { type: Type.STRING } },
                    importance: { type: Type.NUMBER },
                    valence: { type: Type.NUMBER },
                    intensity: { type: Type.NUMBER },
                },
                required: ['kind', 'text', 'themes', 'importance', 'valence', 'intensity'],
            },
        },
        people: {
            type: Type.ARRAY,
            items: {
                type: Type.OBJECT,
                properties: { name: { type: Type.STRING }, relation: { type: Type.STRING }, notes: { type: Type.STRING } },
                required: ['name', 'relation', 'notes'],
            },
        },
        relationship: { type: Type.STRING },
    },
    required: ['narrative', 'mood', 'themes', 'moments', 'people', 'relationship'],
};

export interface ConsolidateInput { sessionId: string; startedAt: number; history: ClientMsg[] }

export function consolidateSession(input: ConsolidateInput): Promise<{ stored: number }> {
    return serial(async () => {
        const convo = input.history.filter(m => m.author === 'user' || m.author === 'ai');
        if (convo.filter(m => m.author === 'user').length < 1) return { stored: 0 };

        const [memories, sessions, people, relationship] = await Promise.all([
            load<Memory[]>('memories.json', []),
            load<Session[]>('sessions.json', []),
            load<Person[]>('people.json', []),
            load<Relationship | null>('relationship.json', null),
        ]);

        const themeCounts = new Map<string, number>();
        memories.forEach(m => m.themes.forEach(t => themeCounts.set(t, (themeCounts.get(t) ?? 0) + 1)));
        const existingThemes = [...themeCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([t]) => t);

        const transcript = convo.map(m => `${m.author === 'user' ? 'HIM' : 'YOU'}: ${clip(m.text, 1200)}`).join('\n');
        const prompt = [
            `[EXISTING THEME LABELS — reuse when they fit]\n${existingThemes.join(', ') || '(none yet)'}`,
            `\n[PEOPLE YOU ALREADY KNOW]\n${people.map(p => `${p.name} (${p.relation}): ${p.notes}`).join('\n') || '(none yet)'}`,
            `\n[CURRENT "WHO WE ARE TO EACH OTHER" — rewrite this]\n${relationship?.text ?? '(nothing yet — this may be near the start)'}`,
            `\n[THIS CONVERSATION]\n${clip(transcript, 60000)}`,
        ].join('\n');

        const r = await askJson<any>(CONSOLIDATE_SYSTEM, prompt, consolidateSchema);
        const now = Date.now();
        const cleanThemes = (a: unknown) => [...new Set(((Array.isArray(a) ? a : []) as string[]).map(t => norm(String(t))).filter(Boolean))].slice(0, 4);

        // Idempotent per session: replace this session's earlier auto-extracted memories, keep everything else.
        const kept = memories.filter(m => !(m.sessionId === input.sessionId && m.source === 'consolidation'));
        const fresh: Memory[] = (Array.isArray(r.moments) ? r.moments : [])
            .filter((m: any) => m?.text)
            .slice(0, 12)
            .map((m: any, i: number): Memory => ({
                id: `m-${now}-${i}`, ts: now, sessionId: input.sessionId,
                kind: m.kind === 'insight' ? 'insight' : 'moment', source: 'consolidation',
                text: clip(String(m.text), 600), themes: cleanThemes(m.themes),
                people: (Array.isArray(m.people) ? m.people : []).map(String).slice(0, 5),
                importance: clamp(m.importance, 1, 10, 5), valence: clamp(m.valence, -1, 1, 0), intensity: clamp(m.intensity, 0, 1, 0.4),
            }));
        const vecs = await embed(fresh.map(m => m.text));
        fresh.forEach((m, i) => { if (vecs[i]) m.embedding = vecs[i]!; });
        await save('memories.json', [...kept, ...fresh]);

        const session: Session = {
            id: input.sessionId, startedAt: input.startedAt, endedAt: now, messageCount: convo.length,
            narrative: clip(String(r.narrative ?? ''), 1200), themes: cleanThemes(r.themes), mood: clip(String(r.mood ?? 'quiet'), 40),
        };
        await save('sessions.json', [...sessions.filter(s => s.id !== input.sessionId), session]);

        const peopleMap = new Map(people.map(p => [p.name.toLowerCase(), p]));
        (Array.isArray(r.people) ? r.people : []).filter((p: any) => p?.name).forEach((p: any) => {
            peopleMap.set(String(p.name).toLowerCase(), {
                name: String(p.name), relation: clip(String(p.relation ?? ''), 60),
                notes: clip(String(p.notes ?? ''), 500), lastMentioned: now,   // notes are rewritten, not appended
            });
        });
        await save('people.json', [...peopleMap.values()]);

        const newRel = String(r.relationship ?? '').trim();
        if (newRel) {
            if (relationship) {
                const hist = await load<Relationship[]>('relationship_history.json', []);
                hist.push(relationship);
                await save('relationship_history.json', hist.slice(-50));
            }
            await save('relationship.json', { text: clip(newRel, 3000), updatedAt: now, version: (relationship?.version ?? 0) + 1 } satisfies Relationship);
        }
        console.log(`🧠 [MEMORY] Session consolidated: ${fresh.length} moments, ${r.people?.length ?? 0} people, themes: ${session.themes.join(', ')}`);
        return { stored: fresh.length };
    });
}

/** Session narratives for the Temporal Calendar. Summaries of the conversation only — never the private journal. */
export const listSessionSummaries = async () =>
    (await load<Session[]>('sessions.json', [])).map(s => ({ id: s.id, narrative: s.narrative, mood: s.mood, themes: s.themes }));

export const memoryStats = async () => ({
    memories: (await load<Memory[]>('memories.json', [])).length,
    sessions: (await load<Session[]>('sessions.json', [])).length,
    people: (await load<Person[]>('people.json', [])).length,
});
