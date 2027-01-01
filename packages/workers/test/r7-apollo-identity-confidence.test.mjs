import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createApolloAdapter,
  enrichApolloProspects,
} from '../dist/enrichment-providers.js';

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('R7 P1-3 Astra counterexample: no expected Apollo ID + different first name + low confidence + returned email -> matched=false, conflicting', async () => {
  const out = await enrichApolloProspects({
    apiKey: 'apollo-r7-key',
    targets: [
      {
        person_id: '00000000-0000-4000-8000-000000000701',
        first_name: 'Maya',
        last_name: 'Chen',
        domain: 'northstar.example',
      },
    ],
    fetchImpl: async () =>
      jsonResponse({
        credits_consumed: 1,
        person: {
          id: 'ap_wrong_person',
          first_name: 'Marcus',
          last_name: 'Chen',
          email: 'marcus.chen@northstar.example',
          email_status: 'extrapolated',
          match_confidence: 'low',
          extrapolated_email_confidence: 0.28,
        },
      }),
  });

  assert.equal(out.matches.length, 1);
  const m = out.matches[0];
  assert.equal(m.matched, false, 'weak/different-first-name match must NEVER return matched=true');
  assert.equal(m.disposition, 'conflicting');
  assert.equal(m.apollo_id, null, 'must not adopt conflicting provider ID');
  assert.equal(m.email, null, 'must not expose conflicting email for contact overwrite');
  assert.deepEqual(m.phones, []);
  assert.deepEqual(m.identity_conflict, {
    expected_apollo_id: null,
    returned_apollo_id: 'ap_wrong_person',
    reason: 'first_name_mismatch',
  });
  assert.equal(m.provenance.provider, 'apollo');
  assert.equal(m.provenance.disposition, 'conflicting');
  assert.equal(m.provenance.confidence, 0.28);
  assert.equal(m.provenance.confidenceLabel, 'low');
  assert.deepEqual(m.provenance.matchedBy, []);
  assert.deepEqual(m.provenance.matchingInputs, ['first_name', 'last_name', 'domain']);
  assert.equal(m.provenance.reason, 'first_name_mismatch_and_low_confidence');
});

test('R7 P1-3: explicit low confidence (label or numeric score) without strong ID/email/LinkedIn anchor yields low_confidence with matched=false', async () => {
  for (const confidenceFields of [
    { match_confidence: 'low' },
    { confidence: 0.42 },
    { match_score: 55 },
    { extrapolated_email_confidence: 0.35 },
  ]) {
    const out = await enrichApolloProspects({
      apiKey: 'apollo-r7-key',
      targets: [
        {
          person_id: 'p-low-1',
          first_name: 'Elena',
          last_name: 'Park',
          domain: 'velocitycloud.example',
        },
      ],
      fetchImpl: async () =>
        jsonResponse({
          person: {
            id: 'ap_low_1',
            first_name: 'Elena',
            last_name: 'Park',
            email: 'elena@velocitycloud.example',
            ...confidenceFields,
          },
        }),
    });

    const m = out.matches[0];
    assert.equal(m.matched, false, `low confidence ${JSON.stringify(confidenceFields)} must not auto-match`);
    assert.equal(m.disposition, 'low_confidence');
    assert.equal(m.email, null);
    assert.equal(m.apollo_id, null);
    assert.equal(m.provenance.provider, 'apollo');
    assert.equal(m.provenance.disposition, 'low_confidence');
    assert.equal(m.provenance.reason, 'provider_low_confidence');
  }
});

test('R7 P1-3: partial match (first_name + domain only, no last_name/email/LinkedIn/Apollo ID) classifies as probable with matched=false', async () => {
  const out = await enrichApolloProspects({
    apiKey: 'apollo-r7-key',
    targets: [
      {
        person_id: 'p-prob-1',
        first_name: 'Alice',
        domain: 'acme.example',
      },
    ],
    fetchImpl: async () =>
      jsonResponse({
        person: {
          id: 'ap_prob_1',
          first_name: 'Alice',
          last_name: 'Wonder',
          email: 'alice@acme.example',
          email_status: 'verified',
        },
      }),
  });

  const m = out.matches[0];
  assert.equal(m.matched, false);
  assert.equal(m.disposition, 'probable');
  assert.equal(m.email, null);
  assert.equal(m.provenance.provider, 'apollo');
  assert.equal(m.provenance.disposition, 'probable');
  assert.equal(m.provenance.reason, 'partial_identity_match_requires_review');
});

test('R7 P1-3: requires strong identity anchors for verified disposition (apollo_id, email, linkedin_url, or full name + business domain)', async () => {
  // 1. Exact Apollo ID
  const byId = await enrichApolloProspects({
    apiKey: 'apollo-r7-key',
    targets: [{ person_id: 'p-1', apollo_id: 'ap_verified_1', first_name: 'Maya' }],
    fetchImpl: async () =>
      jsonResponse({
        person: {
          id: 'ap_verified_1',
          first_name: 'Maya',
          last_name: 'Chen',
          email: 'maya@northstar.example',
          email_status: 'verified',
        },
      }),
  });
  assert.equal(byId.matches[0].matched, true);
  assert.equal(byId.matches[0].disposition, 'verified');
  assert.deepEqual(byId.matches[0].provenance.matchedBy, ['apollo_id']);
  assert.equal(byId.matches[0].email, 'maya@northstar.example');

  // 2. Exact normalized email
  const byEmail = await enrichApolloProspects({
    apiKey: 'apollo-r7-key',
    targets: [{ person_id: 'p-2', email: 'CAROL@northstar.example' }],
    fetchImpl: async () =>
      jsonResponse({
        person: {
          id: 'ap_verified_2',
          first_name: 'Carol',
          last_name: 'Diaz',
          email: 'carol@northstar.example',
          email_status: 'verified',
        },
      }),
  });
  assert.equal(byEmail.matches[0].matched, true);
  assert.equal(byEmail.matches[0].disposition, 'verified');
  assert.deepEqual(byEmail.matches[0].provenance.matchedBy, ['email']);

  // 3. Exact normalized LinkedIn URL
  const byLinkedin = await enrichApolloProspects({
    apiKey: 'apollo-r7-key',
    targets: [{ person_id: 'p-3', linkedin_url: 'https://linkedin.com/in/devon-brooks/' }],
    fetchImpl: async () =>
      jsonResponse({
        person: {
          id: 'ap_verified_3',
          first_name: 'Devon',
          last_name: 'Brooks',
          email: 'devon@northstar.example',
          email_status: 'verified',
          linkedin_url: 'https://www.linkedin.com/in/Devon-Brooks?trk=public',
        },
      }),
  });
  assert.equal(byLinkedin.matches[0].matched, true);
  assert.equal(byLinkedin.matches[0].disposition, 'verified');
  assert.deepEqual(byLinkedin.matches[0].provenance.matchedBy, ['linkedin_url']);

  // 4. Full first + last name + matching business domain
  const byNameDomain = await enrichApolloProspects({
    apiKey: 'apollo-r7-key',
    targets: [
      {
        person_id: 'p-4',
        first_name: 'Elena',
        last_name: 'Park',
        domain: 'https://www.velocitycloud.example/',
      },
    ],
    fetchImpl: async () =>
      jsonResponse({
        person: {
          id: 'ap_verified_4',
          first_name: 'Elena',
          last_name: 'Park',
          email: 'elena.park@velocitycloud.example',
          email_status: 'verified',
          organization: { primary_domain: 'velocitycloud.example' },
        },
      }),
  });
  assert.equal(byNameDomain.matches[0].matched, true);
  assert.equal(byNameDomain.matches[0].disposition, 'verified');
  assert.deepEqual(byNameDomain.matches[0].provenance.matchedBy, ['full_name_and_domain']);
  assert.equal(byNameDomain.matches[0].email, 'elena.park@velocitycloud.example');

  // 5. Full name + consumer domain (gmail.com) is NOT a business domain anchor
  const consumerDomain = await enrichApolloProspects({
    apiKey: 'apollo-r7-key',
    targets: [
      {
        person_id: 'p-5',
        first_name: 'John',
        last_name: 'Smith',
        domain: 'gmail.com',
      },
    ],
    fetchImpl: async () =>
      jsonResponse({
        person: {
          id: 'ap_gmail_1',
          first_name: 'John',
          last_name: 'Smith',
          email: 'john.smith@gmail.com',
          email_status: 'verified',
        },
      }),
  });
  assert.equal(consumerDomain.matches[0].matched, false);
  assert.equal(consumerDomain.matches[0].disposition, 'probable');
  assert.equal(consumerDomain.matches[0].email, null);
});

test('R7 P1-3: removes unsafe positional-only bulk fallback so returned items lacking usable identity keys never overwrite contacts', async () => {
  const out = await enrichApolloProspects({
    apiKey: 'apollo-r7-key',
    targets: [
      { person_id: 'p-pos-1', first_name: 'Alice', organization_name: 'Acme' },
      { person_id: 'p-pos-2', first_name: 'Bob', organization_name: 'Beta' },
    ],
    fetchImpl: async () =>
      jsonResponse({
        credits_consumed: 2,
        matches: [
          {
            id: 'ap_stranger_1',
            first_name: 'Zara',
            last_name: 'Unknown',
            email: 'zara@stranger.example',
            email_status: 'verified',
          },
          {
            id: 'ap_stranger_2',
            first_name: 'Yuki',
            last_name: 'Other',
            email: 'yuki@other.example',
            email_status: 'verified',
          },
        ],
      }),
  });

  assert.equal(out.matches.length, 2);
  for (const m of out.matches) {
    assert.equal(m.matched, false, 'positional-only bulk item must not match');
    assert.equal(m.disposition, 'unresolved');
    assert.equal(m.email, null, 'must never overwrite contact email from positional fallback');
    assert.equal(m.apollo_id, null);
    assert.equal(m.provenance.provider, 'apollo');
    assert.equal(m.provenance.disposition, 'unresolved');
    assert.equal(m.provenance.reason, 'bulk_match_missing_identity_key');
  }
});

test('R7 P1-3: bulk composite name+domain matching rejects ambiguous duplicate candidates cleanly', async () => {
  const out = await enrichApolloProspects({
    apiKey: 'apollo-r7-key',
    targets: [
      { person_id: 'p-dup-1', first_name: 'Alex', last_name: 'Kim', domain: 'bigcorp.example' },
      { person_id: 'p-uniq-2', email: 'pat@bigcorp.example' },
    ],
    fetchImpl: async () =>
      jsonResponse({
        credits_consumed: 2,
        matches: [
          { id: 'ap_alex_1', first_name: 'Alex', last_name: 'Kim', email: 'alex.kim1@bigcorp.example', email_status: 'verified' },
          { id: 'ap_alex_2', first_name: 'Alex', last_name: 'Kim', email: 'alex.kim2@bigcorp.example', email_status: 'verified' },
          { id: 'ap_pat', first_name: 'Pat', last_name: 'Lee', email: 'pat@bigcorp.example', email_status: 'verified' },
        ],
      }),
  });

  assert.equal(out.matches[0].matched, false);
  assert.equal(out.matches[0].disposition, 'unresolved');
  assert.equal(out.matches[0].provenance.reason, 'ambiguous_bulk_name_domain_match');
  assert.equal(out.matches[0].email, null);

  assert.equal(out.matches[1].matched, true);
  assert.equal(out.matches[1].disposition, 'verified');
  assert.equal(out.matches[1].email, 'pat@bigcorp.example');
});

test('R7 P1-3: createApolloAdapter rejects low-confidence or conflicting-identity (including last_name mismatch) /people/match responses', async () => {
  const lowConfAdapter = createApolloAdapter({
    apiKey: 'apollo-r7-key',
    fetchImpl: async () =>
      jsonResponse({
        person: {
          first_name: 'Wrong',
          email: 'wrong@other.example',
          title: 'CEO',
          match_confidence: 'low',
        },
      }),
  });
  const res = await lowConfAdapter.lookup({
    email: 'maya@northstar.example',
    name: 'Maya Chen',
    domain: 'northstar.example',
  });
  assert.equal(res, null);

  // When email is absent in Apollo response, matching first_name but mismatched last_name must still be rejected
  const lastNameMismatchAdapter = createApolloAdapter({
    apiKey: 'apollo-r7-key',
    fetchImpl: async () =>
      jsonResponse({
        person: {
          first_name: 'Maya',
          last_name: 'TotallyDifferent',
          title: 'VP Sales',
        },
      }),
  });
  const lastMismatchRes = await lastNameMismatchAdapter.lookup({
    email: 'maya@northstar.example',
    name: 'Maya Chen',
    domain: 'northstar.example',
  });
  assert.equal(lastMismatchRes, null);

  // Also reject last_name mismatch when returned only inside full `name`
  const fullNameMismatchAdapter = createApolloAdapter({
    apiKey: 'apollo-r7-key',
    fetchImpl: async () =>
      jsonResponse({
        person: {
          name: 'Maya TotallyDifferent',
          title: 'VP Sales',
        },
      }),
  });
  assert.equal(
    await fullNameMismatchAdapter.lookup({
      email: 'maya@northstar.example',
      name: 'Maya Chen',
      domain: 'northstar.example',
    }),
    null,
  );

  // Matching full name (when email is absent and confidence is not low) succeeds
  const matchingFullNameAdapter = createApolloAdapter({
    apiKey: 'apollo-r7-key',
    fetchImpl: async () =>
      jsonResponse({
        person: {
          first_name: 'Maya',
          last_name: 'Chen',
          title: 'VP Operations',
        },
      }),
  });
  const okRes = await matchingFullNameAdapter.lookup({
    email: 'maya@northstar.example',
    name: 'Maya Chen',
    domain: 'northstar.example',
  });
  assert.deepEqual(okRes, { title: 'VP Operations' });
});
