import assert from "node:assert/strict";
import test from "node:test";
import { ContactVerificationStatus } from "../generated/client/client.js";
import {
  buildCampaignAudienceWhere,
  campaignAudienceSqlWhere,
  campaignSegmentSchema,
} from "../src/campaign-audience.js";

test("campaign segment validation requires at least one supported filter", () => {
  assert.equal(campaignSegmentSchema.safeParse({}).success, false);
  assert.equal(campaignSegmentSchema.safeParse({ customFieldKey: "company" }).success, false);
  assert.equal(campaignSegmentSchema.safeParse({ verificationStatus: "NOT_A_STATUS" }).success, false);
  assert.equal(campaignSegmentSchema.safeParse({
    search: "Acme",
    verificationStatus: ContactVerificationStatus.VALID,
    customFieldKey: "company",
    customFieldValue: "Acme Inc.",
  }).success, true);
});

test("campaign segment filters use the tenant scope and existing contact filter semantics", () => {
  const where = buildCampaignAudienceWhere("org-1", [], {
    search: "Acme",
    verificationStatus: ContactVerificationStatus.VALID,
    customFieldKey: "company",
    customFieldValue: "Acme Inc.",
  });
  assert.deepEqual(where, {
    organizationId: "org-1",
    OR: [
      { email: { contains: "Acme", mode: "insensitive" } },
      { firstName: { contains: "Acme", mode: "insensitive" } },
      { lastName: { contains: "Acme", mode: "insensitive" } },
    ],
    verificationStatus: ContactVerificationStatus.VALID,
    customFields: { path: ["company"], equals: "Acme Inc." },
  });
});

test("campaign list audiences include any selected list and can page by contact id", () => {
  assert.deepEqual(buildCampaignAudienceWhere("org-1", ["list-1", "list-2"], null, "contact-1"), {
    organizationId: "org-1",
    id: { gt: "contact-1" },
    listMemberships: { some: { listId: { in: ["list-1", "list-2"] } } },
  });
});

test("campaign segment SQL binds filter values instead of embedding them", () => {
  const search = "' OR 1=1 --";
  const fieldValue = "Acme' OR true --";
  const where = campaignAudienceSqlWhere("organization-id", [], {
    search,
    customFieldKey: "company",
    customFieldValue: fieldValue,
  });
  assert.equal(where.sql.includes(search), false);
  assert.equal(where.sql.includes(fieldValue), false);
  assert.ok(where.values.includes("organization-id"));
  assert.ok(where.values.includes(`%${search}%`));
  assert.ok(where.values.includes("company"));
  assert.ok(where.values.includes(fieldValue));
});
