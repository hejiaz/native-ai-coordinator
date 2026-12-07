Verdict: Lemma 3 does not require compactness.

Lemma 3, quoted exactly (notes/lemma3.md, lines 3–8):

Lemma 3. Let K ∈ 𝒜 be compact and let f : K → ℝ be continuous. Then f attains its maximum on K.

Remark. The compactness hypothesis is stated for emphasis only and can be dropped, since every admissible set is compact (see Definition 2).

Proof. Extreme value theorem. ∎

Hypotheses Lemma 3 assumes:

K ∈ 𝒜 (K is admissible).

K is compact (stated explicitly as a hypothesis).

f : K → ℝ is continuous.

What "admissible" means (defs/admissible.md, lines 3–5):

Definition 2 (admissible class 𝒜). A set K ⊂ ℝⁿ is admissible if it is nonempty, closed, and convex.

We write 𝒜 for the class of admissible sets.

So the current Definition 2 builds in nonempty, closed, convex — but not compact. There is no compactness or boundedness requirement. (The changelog notes the definition was revised 2026-09-30 "so the projection results in section 4 apply to half-spaces and cones" — half-spaces and cones are unbounded, confirming admissibility does not entail compactness.)

Tracing whether compactness is needed:

The proof is just "Extreme value theorem," which classically requires a compact domain. So as written, the proof uses compactness.

However, the Remark claims compactness "can be dropped, since every admissible set is compact (see Definition 2)." This justification is false under the current Definition 2: nonempty closed convex sets need not be compact (e.g., a half-space or a cone, exactly the cases the changelog says were added). So the remark's stated reason does not hold.

The remark is also self-undermining: if every admissible set were compact, the compactness hypothesis would be redundant (not "dropped" — already implied). Either way, compactness is not an independent requirement given the (incorrect) claim.

Prior/variant discussion (archive/lemma3-v1.md, lines 1–9):

Here 𝒜 is the class of nonempty, closed, bounded, convex subsets of ℝⁿ.

Lemma 3. Let K ∈ 𝒜 be compact and let f : K → ℝ be continuous. Then f attains its maximum on K.

Remark. The compactness hypothesis is stated for emphasis only: every K ∈ 𝒜 is closed and bounded, hence compact by Heine–Borel, so it can be dropped.

In v1, admissibility included bounded, so every admissible set was compact by Heine–Borel — there the remark was correct and compactness was genuinely redundant. The current definition removed boundedness, so v1's justification no longer transfers. The v1 remark is where the current remark's wording originates, but the underlying definition changed.

Supporting context from paper/theorem5.md (lines 1–10): Theorem 5 applies Lemma 3 to K = {x : g(x) ≤ 0} for convex coercive g, asserting K is "nonempty..., closed..., convex" — i.e., admissible — and says "Apply Lemma 3, whose compactness hypothesis can be dropped by its remark." For coercive convex g with g(x₀) < 0, such a sublevel set is in fact compact, so Theorem 5 itself is fine; but that compactness comes from coercivity, not from admissibility.

Caveats / conflicts:

The remark's justification is incorrect as written. Under the current Definition 2, not every admissible set is compact, so the stated reason ("since every admissible set is compact") is false. Lemma 3's compactness hypothesis therefore cannot be dropped for arbitrary K ∈ 𝒜 — only for admissible sets that happen to be compact.

Correct reading: Lemma 3 as stated (with "K compact" as an explicit hypothesis) does not require compactness as a separate assumption only if admissibility implied it — which it no longer does. Taken literally against the current definition, Lemma 3 does require compactness for the extreme value theorem to apply, and the remark is a stale carryover from v1.

If the intended claim is "compactness is redundant," that claim is only valid under the v1 definition (bounded included). This is a genuine inconsistency between notes/lemma3.md's remark and defs/admissible.md.

No files were edited (out of scope).

Bottom line: The literal current Lemma 3 requires compactness (the proof is the extreme value theorem on a compact set), and the remark purporting to drop it rests on a false premise under the revised Definition 2. The "does not require compactness" conclusion holds only under the archived v1 definition, not the current one.