// mentions.ts — pure @-mention logic (threaded-replies spec 2026-07-04).
//
// No DOM, no network. Participants are derived from already-loaded marker
// state; refs are display/routing hints only — never a security boundary.

import type { Annotation, PrincipalRef } from "@draftmesh/contracts";
import { nameAddressesDisplayName } from "@draftmesh/engine/docs/principal-match";
import type { CurrentPrincipal } from "./identity-store";

/**
 * A mentionable GROUP (comment-mentions spec D7). Deliberately NOT a
 * `PrincipalRef`: a group is not a principal, so groups never enter the
 * participant list (which also feeds the Assign picker — `assignedTo` must
 * never be a group). A group pick resolves to a `{name, groupId}` ref, valid
 * only inside `mentions[]`.
 */
export interface MentionableGroupRef {
  groupId: string;
  name: string;
  memberCount: number;
}

function refKey(ref: PrincipalRef): string {
  if (ref.groupId !== undefined && ref.groupId !== "") return `group:${ref.groupId}`;
  return ref.principalId !== undefined && ref.principalId !== ""
    ? `id:${ref.principalId}`
    : `name:${ref.name.toLowerCase()}`;
}

/**
 * Merge principal refs from more than one source into one picker list
 * (AGENT-008: registry agents alongside the humans derived from markers).
 *
 * Two passes, and the order matters. Everything carrying a `principalId` is
 * taken first, EARLIEST WINS — so a caller that puts the authoritative source
 * (the agent registry, which knows `principalKind: "agent"`) at the front gets
 * its entry rather than the marker-derived one. Only then are id-less refs
 * considered, and one is dropped when a kept ref already goes by that name:
 * the same person seen once with an id and once without is one participant,
 * not two rows that differ only in whether the badge renders.
 *
 * Sorted by name, like `deriveParticipants`, for stable typeahead ordering.
 *
 * Group refs (comment-mentions D7) are distinct-by-groupId: they never merge
 * with a person or agent that happens to share the name, and never claim a
 * name for the id-less dedup pass — a group is not a principal.
 */
export function dedupePrincipalRefs(refs: PrincipalRef[]): PrincipalRef[] {
  const byKey = new Map<string, PrincipalRef>();
  const keptNames = new Set<string>();

  for (const ref of refs) {
    if (ref.groupId === undefined || ref.groupId === "") continue;
    const key = `group:${ref.groupId}`;
    if (!byKey.has(key)) byKey.set(key, ref);
  }
  for (const ref of refs) {
    if (ref.groupId !== undefined && ref.groupId !== "") continue;
    if (ref.principalId === undefined || ref.principalId === "") continue;
    const key = `id:${ref.principalId}`;
    if (byKey.has(key)) continue;
    byKey.set(key, ref);
    keptNames.add(ref.name.toLowerCase());
  }
  for (const ref of refs) {
    if (ref.groupId !== undefined && ref.groupId !== "") continue;
    if (ref.principalId !== undefined && ref.principalId !== "") continue;
    const lower = ref.name.toLowerCase();
    if (keptNames.has(lower)) continue;
    byKey.set(`name:${lower}`, ref);
    keptNames.add(lower);
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Unique principals seen across the given markers (authors, reply authors,
 * mentions, assignees) plus self. Deduped principalId-first, then by
 * case-insensitive name. Sorted by name for stable typeahead ordering.
 */
export function deriveParticipants(markers: Annotation[], self: CurrentPrincipal | null): PrincipalRef[] {
  const byKey = new Map<string, PrincipalRef>();
  function put(ref: PrincipalRef): void {
    // A stored mention may be a group ref (comment-mentions D1). Groups are
    // not principals: they must not surface as participants, or they would
    // leak into the Assign picker (assignedTo-to-group is rejected at the
    // HTTP boundary).
    if (ref.groupId !== undefined && ref.groupId !== "") return;
    const key = refKey(ref);
    if (!byKey.has(key)) byKey.set(key, ref);
  }
  if (self !== null) {
    put({ name: self.displayName, principalId: self.principalId, principalKind: self.principalKind });
  }
  for (const m of markers) {
    if (m.author != null && m.author !== "") {
      put({
        name: m.author,
        ...(m.principalId !== undefined ? { principalId: m.principalId } : {}),
        ...(m.principalKind !== undefined ? { principalKind: m.principalKind } : {}),
      });
    }
    if (m.assignedTo !== undefined) put(m.assignedTo);
    for (const ref of m.mentions ?? []) put(ref);
    for (const r of m.replies) {
      if (r.author != null && r.author !== "") {
        put({
          name: r.author,
          ...(r.principalId !== undefined ? { principalId: r.principalId } : {}),
          ...(r.principalKind !== undefined ? { principalKind: r.principalKind } : {}),
        });
      }
      for (const ref of r.mentions ?? []) put(ref);
    }
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The "@query" token containing the caret, or null. A token starts at an "@"
 * that is at start-of-text or preceded by whitespace; the query is the run of
 * non-whitespace between the "@" and the caret.
 */
export function findActiveMentionToken(text: string, caret: number): { start: number; query: string } | null {
  const upto = text.slice(0, caret);
  const at = upto.lastIndexOf("@");
  if (at === -1) return null;
  if (at > 0 && !/\s/.test(upto[at - 1]!)) return null;
  const query = upto.slice(at + 1);
  if (/\s/.test(query)) return null;
  return { start: at, query };
}

/**
 * Structured refs for every @token in the text. Each token is matched against
 * participants — and mentionable groups (comment-mentions D7), which resolve
 * to `{name, groupId}` refs — by longest case-insensitive name prefix (so
 * multi-word names like "@Sasha Harper" resolve). A matched name must end at
 * a word boundary. When a person and a group share a name, the person wins:
 * the sort below is stable and participants precede groups in the candidate
 * list. Unmatched tokens become name-only refs (the single non-whitespace
 * word after the "@"). Deduped by groupId/principalId-first key.
 */
export function extractMentionRefs(
  text: string,
  participants: PrincipalRef[],
  groups: MentionableGroupRef[] = [],
  /**
   * Issue #1289: name-only refs an edited message already stores. The picker
   * no longer lists them, so without this an untouched "@Dana Whitfield" would
   * re-extract as "@Dana". One is used only where it EXTENDS the best listed
   * match by a whole word (or nothing listed matches): a listed person or
   * group of the same name, or a stored "Claude," against a listed "Claude",
   * still wins.
   */
  fallbacks: PrincipalRef[] = []
): PrincipalRef[] {
  const candidates: PrincipalRef[] = [
    ...participants,
    ...groups.map((g) => ({ name: g.name, groupId: g.groupId })),
  ];
  const byLength = (a: PrincipalRef, b: PrincipalRef): number => b.name.length - a.name.length;
  const sorted = candidates.sort(byLength);
  const sortedFallbacks = fallbacks.filter((f) => f.name.trim() !== "").sort(byLength);
  const found = new Map<string, PrincipalRef>();
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "@") continue;
    if (i > 0 && !/\s/.test(text[i - 1]!)) continue;
    const rest = text.slice(i + 1);
    const matches = (p: PrincipalRef): boolean => {
      if (!rest.toLowerCase().startsWith(p.name.toLowerCase())) return false;
      const next = rest[p.name.length];
      return next === undefined || !/[\p{L}\p{N}_-]/u.test(next);
    };
    const listed = sorted.find(matches);
    const stored = sortedFallbacks.find(matches);
    const match =
      stored !== undefined &&
      (listed === undefined ||
        (stored.name.length > listed.name.length && /\s/.test(stored.name[listed.name.length] ?? "")))
        ? stored
        : listed;
    let ref: PrincipalRef | null;
    if (match !== undefined) {
      ref = match;
    } else {
      const word = /^[^\s@]+/.exec(rest)?.[0] ?? "";
      ref = word === "" ? null : { name: word };
    }
    if (ref !== null) {
      const key = refKey(ref);
      if (!found.has(key)) found.set(key, ref);
    }
  }
  return [...found.values()];
}

/**
 * Resolve a name TYPED INTO A FREE-TEXT ROW (the request picker's "Someone
 * else's name") to a listed participant, so the ref that is stored carries
 * that participant's principalId instead of being a sticky note.
 *
 * The rule is the engine's own "does this name address that label?"
 * (`nameAddressesDisplayName`: the whole label, or a single word of it), so
 * "Raj" resolves to the listed "Raj Mehta" — the same rule that would later
 * decide whether a name-only `{name:"Raj"}` reached him, applied one step
 * earlier where it can still pick up the id. When more than one participant
 * answers to the name, an exact label wins if exactly one has it; otherwise
 * the typed name stays name-only rather than guessing between people. An
 * unmatched name stays name-only too — it is still a requestee in its own
 * right. Never null for non-blank input; null only for blank.
 */
export function resolveTypedRef(
  typed: string,
  candidates: readonly PrincipalRef[]
): PrincipalRef | null {
  const name = typed.trim();
  if (name === "") return null;
  const answering = candidates.filter(
    (c) => typeof c.name === "string" && nameAddressesDisplayName(name, c.name)
  );
  if (answering.length === 1) return answering[0] ?? { name };
  if (answering.length > 1) {
    const exact = answering.filter((c) => c.name.trim().toLowerCase() === name.toLowerCase());
    if (exact.length === 1) return exact[0] ?? { name };
  }
  return { name };
}

function hasId(value: string | undefined): boolean {
  return value !== undefined && value !== "";
}

/**
 * Issue #1168: the @-names in `text` that will reach nobody — the refs
 * extractMentionRefs would store with neither a principalId nor a groupId,
 * agents excepted. The same rule as the posted chip's **not linked** state
 * (annotation-chip's MentionChip `routed`), applied while the comment is
 * still being written, so the composer can say so before it is posted.
 */
export function unlinkedMentionRefs(
  text: string,
  participants: PrincipalRef[],
  groups: MentionableGroupRef[] = []
): PrincipalRef[] {
  const found = new Map<string, PrincipalRef>();
  for (const ref of extractMentionRefs(text, participants, groups)) {
    if (hasId(ref.principalId) || hasId(ref.groupId) || ref.principalKind === "agent") continue;
    // "Thanks @Raj, can you" — the comma closes the sentence, it is not part of the name.
    const name = stripTrailingPunctuation(ref.name);
    if (name === "") continue;
    const key = name.toLowerCase();
    if (!found.has(key)) found.set(key, { ...ref, name });
  }
  return [...found.values()];
}

/** Sentence punctuation that may close a typed @-name ("@Raj," "@Raj?" "(@Raj)"). */
const TRAILING_MENTION_PUNCTUATION = /[.,;:!?)\]]+$/;

function stripTrailingPunctuation(word: string): string {
  return word.replace(TRAILING_MENTION_PUNCTUATION, "");
}

/**
 * Issue #1168: the one listed PERSON (never an agent, never an id-less ref) a
 * typed, unlinked @-name most plausibly meant, or null. First the
 * resolveTypedRef rule (the whole label or one word of it, an exact label
 * breaking a tie); failing that, a unique case-insensitive prefix of the
 * label or of one of its words ("Mari" → "Marisol Vega"). Two candidates is
 * null — the composer offers a fix only when there is no guess to make.
 */
export function suggestMentionFix(
  name: string,
  participants: readonly PrincipalRef[]
): PrincipalRef | null {
  const typed = name.trim();
  if (typed === "") return null;
  const people = participants.filter(
    (p) => hasId(p.principalId) && !hasId(p.groupId) && p.principalKind !== "agent"
  );
  const resolved = resolveTypedRef(typed, people);
  if (resolved !== null && hasId(resolved.principalId)) return resolved;
  const lower = typed.toLowerCase();
  const prefixed = people.filter((p) => {
    const label = p.name.trim().toLowerCase();
    if (label.startsWith(lower)) return true;
    return label.split(/\s+/).some((word) => word.startsWith(lower));
  });
  return prefixed.length === 1 ? (prefixed[0] ?? null) : null;
}

/**
 * Issue #1168: `text` with its FIRST unlinked `@typed` token replaced by
 * `@fullName` — the token unlinkedMentionRefs named. It walks the `@`s the way
 * extractMentionRefs does (at start of text or after whitespace), skips any
 * `@` whose longest-first match is a linked participant or group (e.g. the
 * `@Raj Mehta` before an unlinked `@Raj`), takes an id-less participant's name
 * as the token, and otherwise takes the fallback word with its trailing sentence
 * punctuation stripped. Only that stripped span is replaced, so "@Raj," keeps
 * its comma. Case-insensitive; unchanged when nothing matches.
 */
export function replaceMentionToken(
  text: string,
  typed: string,
  fullName: string,
  participants: PrincipalRef[] = [],
  groups: MentionableGroupRef[] = []
): string {
  if (typed === "") return text;
  const sorted: PrincipalRef[] = [
    ...participants,
    ...groups.map((g) => ({ name: g.name, groupId: g.groupId })),
  ].sort((a, b) => b.name.length - a.name.length);
  const wanted = typed.toLowerCase();
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "@") continue;
    if (i > 0 && !/\s/.test(text[i - 1]!)) continue;
    const rest = text.slice(i + 1);
    const match = sorted.find((p) => {
      if (!rest.toLowerCase().startsWith(p.name.toLowerCase())) return false;
      const next = rest[p.name.length];
      return next === undefined || !/[\p{L}\p{N}_-]/u.test(next);
    });
    // Only a LINKED match is skipped. An id-less participant (left by an
    // earlier unlinked post) is the very token unlinkedMentionRefs reported.
    if (match !== undefined && (hasId(match.principalId) || hasId(match.groupId) || match.principalKind === "agent")) {
      continue;
    }
    const word = stripTrailingPunctuation(
      match !== undefined ? rest.slice(0, match.name.length) : (/^[^\s@]+/.exec(rest)?.[0] ?? "")
    );
    if (word === "" || word.toLowerCase() !== wanted) continue;
    return text.slice(0, i + 1) + fullName + text.slice(i + 1 + word.length);
  }
  return text;
}
