import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// Guards computeStatusSignature(detected) — the per-workflow override-scoping
// signature (key suffix `flowDash.statusCategoryOverrides.v1::<sig>`). The
// serialization MUST be injective: two genuinely different workflows must never
// hash to the same key, or one board's status-category overrides silently apply
// to another (wrong Cycle/WIP/CFD categorisation — the exact bleed the scoping
// exists to prevent).
//
// The serialization delimits id<->name (U+0001) and entry<->entry (U+0002). Those
// delimiters are the whole point: without them {id:'1',name:'2Foo'} and
// {id:'12',name:'Foo'} both serialise to "12Foo" and collide, and {id:'1',name:''}
// + {id:'23',name:''} collides with {id:'12',name:''} + {id:'3',name:''} across the
// entry boundary. (The delimiters would be INVISIBLE as raw control bytes,
// which a control-char-stripping file reader can't see — they're written as /
//  escapes so they survive editing and review.)
//
// Mutation-proof: delete either delimiter from computeStatusSignature in index.html
// and the corresponding pair collides -> the matching assertion fails.

test.describe('computeStatusSignature injectivity (review cluster F)', () => {
  test('digit-adjacent id/name pairs and entry boundaries do not collide', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      // (a) id<->name boundary: "1"+"2Foo" vs "12"+"Foo" — same concatenation.
      const a1 = computeStatusSignature([{ id: '1', name: '2Foo' }]);
      const a2 = computeStatusSignature([{ id: '12', name: 'Foo' }]);
      // (b) entry boundary: two two-status sets whose per-entry strings concatenate
      // to the same text once the ENTRY delimiter is dropped (both flatten to
      // ""++"1"++"1"). Only the U+0002 between entries keeps them apart —
      // so this pair is the load-bearing guard for the entry delimiter specifically
      // (the id<->name delimiter alone does NOT separate them).
      const b1 = computeStatusSignature([{ id: '', name: '' }, { id: '1', name: '1' }]);
      const b2 = computeStatusSignature([{ id: '', name: '1' }, { id: '', name: '1' }]);
      // Sanity: identical sets DO hash identically (re-export of the same board
      // must reuse its override key), and order-independence holds (sorted basis).
      const same = computeStatusSignature([{ id: '5', name: 'Done' }, { id: '2', name: 'To Do' }]);
      const sameReordered = computeStatusSignature([{ id: '2', name: 'To Do' }, { id: '5', name: 'Done' }]);
      const empty = computeStatusSignature([]);
      return { a1, a2, b1, b2, same, sameReordered, empty };
    });

    // The collision pairs must be DISTINCT (this is what the delimiters buy).
    expect(r.a1).not.toBe(r.a2);
    expect(r.b1).not.toBe(r.b2);
    // The stable-key guarantees the scoping relies on.
    expect(r.same).toBe(r.sameReordered);
    expect(r.empty).toBe('');
  });
});

// Signature stability under a custom status RENAME (value-pin).
//
// computeStatusSignature MUST read the DETECTED name (s.name) and ignore any
// per-status custom-override name. The function runs BEFORE normalizeRows folds
// custom names into the detected set (index.html: signature at ~L4248, custom-name
// fold-in at ~L4300), so the override key is keyed on the DETECTED workflow. If the
// signature instead keyed on the override name, renaming a status in the panel would
// shift its own override store key — orphaning the very override that triggered the
// rename (documented invariant at the function's header comment).
test.describe('computeStatusSignature ignores custom override name (rename stability)', () => {
  test('a custom-override name on a detected entry does not change the signature', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      // One status, detected name "In Progress". Attach a SEPARATE custom-override
      // name ("Building") on the same entry — the field a rename would populate.
      const detectedName = 'In Progress';
      const renamedName = 'Building';
      const withCustom = computeStatusSignature([
        // @ts-expect-error — a deliberate extra field the signature must ignore; the declaration takes only id and name
        { id: '3', name: detectedName, customName: renamedName }
      ]);
      // Independent baseline: the SAME detected entry with NO custom name. This is
      // computed without touching the field the mutation reads, so the equality is
      // non-vacuous — it asserts the signature is a function of (id, detected name)
      // ALONE, regardless of any override name riding along.
      const withoutCustom = computeStatusSignature([
        { id: '3', name: detectedName }
      ]);
      // Cross-check: a signature built from the RENAMED name as the detected name is
      // genuinely different — proving the names are distinguishable, so "withCustom
      // == withoutCustom" can only hold because the custom name was ignored (not
      // because the two names happen to hash alike).
      const asIfRenamedWereDetected = computeStatusSignature([
        { id: '3', name: renamedName }
      ]);
      return { withCustom, withoutCustom, asIfRenamedWereDetected };
    });

    // The override name is ignored: signature depends only on (id, detected name).
    expect(r.withCustom).toBe(r.withoutCustom);
    // Guard against a vacuous pass: the two names DO produce different signatures,
    // so the equality above is meaningful.
    expect(r.asIfRenamedWereDetected).not.toBe(r.withoutCustom);
  });
});
